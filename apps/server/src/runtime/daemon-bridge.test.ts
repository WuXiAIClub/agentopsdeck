import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { antigravityConfig } from '../antigravity/config.js';
import { loadConfig } from '../config.js';
import { parsePosixProcessGroupTable } from '../connector/private-worker-supervision.js';
import { AodSelfUpdateService } from '../system/self-update.js';
import {
  RuntimeDaemonBridge,
  connectRuntimeDaemon,
  formatRuntimeDaemonEndpoint,
  isWindowsNamedPipePath,
  normalizeWindowsNamedPipePath,
  parseRuntimeDaemonEndpoint,
  probeRuntimeDaemonStatus,
} from './daemon-bridge.js';

const MOCK_BIDIR_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let initCount = 0;
let serverReplyReceived = null;
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    initCount += 1;
    process.stdout.write(JSON.stringify({ id: msg.id, result: { serverPid: process.pid, initCount } }) + '\\n');
    return;
  }
  if (msg.method === 'trigger/bidir') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ id: 'srv-req-1', method: 'approval/request', params: { action: 'run' } }) + '\\n');
      process.stdout.write(JSON.stringify({ id: msg.id, result: { delayedResult: 'ok-after-detach' } }) + '\\n');
    }, 45);
    return;
  }
  if (msg.id === 'srv-req-1' && 'result' in msg) {
    serverReplyReceived = msg.result;
    return;
  }
  if (msg.method === 'get/server-reply') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { serverReplyReceived } }) + '\\n');
    return;
  }
});
`;

function createJsonLineReader(stream: NodeJS.ReadableStream) {
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<{ resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }> = [];
  let buffer = '';
  stream.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString('utf8');
    while (true) {
      const idx = buffer.indexOf('\n');
      if (idx < 0) break;
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      } else {
        queue.push(parsed);
      }
    }
  });
  return (timeoutMs = 3_000): Promise<Record<string, unknown>> => {
    const queued = queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((item) => item.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error('Timed out waiting for JSON line from runtime daemon'));
      }, timeoutMs);
      waiters.push({ resolve, reject, timer });
    });
  };
}

test('parseRuntimeDaemonEndpoint supports Windows named pipes, Unix sockets, and loopback TCP', () => {
  assert.equal(isWindowsNamedPipePath('\\\\.\\pipe\\aod-codex'), true);
  assert.equal(isWindowsNamedPipePath('//./pipe/aod-codex'), true);
  assert.equal(isWindowsNamedPipePath('/tmp/aod-codex.sock'), false);
  assert.equal(normalizeWindowsNamedPipePath('//./pipe/aod-codex'), '\\\\.\\pipe\\aod-codex');

  const pipeEndpoint = parseRuntimeDaemonEndpoint('//./pipe/aod-test', undefined);
  assert.deepEqual(pipeEndpoint, { kind: 'pipe', pipePath: '\\\\.\\pipe\\aod-test' });
  assert.equal(formatRuntimeDaemonEndpoint(pipeEndpoint!), '\\\\.\\pipe\\aod-test');

  const tcpEndpoint = parseRuntimeDaemonEndpoint(undefined, 'tcp://127.0.0.1:19888');
  assert.deepEqual(tcpEndpoint, { kind: 'tcp', host: '127.0.0.1', port: 19888 });
  assert.equal(formatRuntimeDaemonEndpoint(tcpEndpoint!), 'tcp://127.0.0.1:19888');
});

test('RuntimeDaemonBridge buffers bidirectional server requests & responses across detach and supports non-disruptive probe', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aod-runtime-daemon-'));
  const socketPath = path.join(dir, 'runtime.sock');
  const bridge = new RuntimeDaemonBridge({
    runtime: 'antigravity',
    endpoint: { kind: 'unix', socketPath },
    command: process.execPath,
    args: ['-e', MOCK_BIDIR_SCRIPT],
    cwd: dir,
    flushOnInitializeResult: true,
    logger: () => {},
  });
  try {
    await bridge.start();
    const firstPid = bridge.childPid;
    assert.ok(typeof firstPid === 'number' && firstPid > 0);

    const client1 = await connectRuntimeDaemon({ kind: 'unix', socketPath });
    const read1 = createJsonLineReader(client1.stdout);
    client1.stdin.write(`${JSON.stringify({ id: 1, method: 'initialize', params: {} })}\n`);
    const init1 = await read1();
    assert.equal((init1.result as { serverPid: number }).serverPid, firstPid);

    // Non-disruptive status probe must NOT displace active client1
    const probeWhileAttached = await probeRuntimeDaemonStatus({ kind: 'unix', socketPath });
    assert.ok(probeWhileAttached);
    assert.equal(probeWhileAttached.ok, true);
    assert.equal(probeWhileAttached.runtime, 'antigravity');
    assert.equal(probeWhileAttached.childAlive, true);
    assert.equal(probeWhileAttached.childPid, firstPid);
    assert.equal(probeWhileAttached.clientAttached, true);

    // Trigger delayed response + server-initiated request, then detach before they arrive
    client1.stdin.write(`${JSON.stringify({ id: 2, method: 'trigger/bidir', params: {} })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    client1.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const probeWhileDetached = await probeRuntimeDaemonStatus({ kind: 'unix', socketPath });
    assert.ok(probeWhileDetached);
    assert.equal(probeWhileDetached.ok, true);
    assert.equal(probeWhileDetached.clientAttached, false);
    assert.ok(probeWhileDetached.bufferedServerRequests >= 1);
    assert.ok(probeWhileDetached.bufferedResponses >= 1);

    // Reconnect: flushOnInitializeResult=true replays buffered server request & response right after initialize
    const client2 = await connectRuntimeDaemon({ kind: 'unix', socketPath });
    const read2 = createJsonLineReader(client2.stdout);
    client2.stdin.write(`${JSON.stringify({ id: 10, method: 'initialize', params: {} })}\n`);
    const init2 = await read2();
    assert.equal((init2.result as { initCount: number }).initCount, 1);

    const replayed1 = await read2();
    const replayed2 = await read2();
    const replayed = [replayed1, replayed2];
    const srvReq = replayed.find((item) => item.id === 'srv-req-1' && item.method === 'approval/request');
    const delayedResp = replayed.find((item) => item.id === 2 && (item.result as { delayedResult?: string })?.delayedResult === 'ok-after-detach');
    assert.ok(srvReq, 'expected buffered server-to-client request to be replayed');
    assert.ok(delayedResp, 'expected buffered in-flight response to be replayed');

    // Reply to the replayed server-initiated request and confirm child received it
    client2.stdin.write(`${JSON.stringify({ id: 'srv-req-1', result: { approved: true } })}\n`);
    client2.stdin.write(`${JSON.stringify({ id: 11, method: 'get/server-reply', params: {} })}\n`);
    const verifyReply = await read2();
    assert.deepEqual((verifyReply.result as { serverReplyReceived: unknown }).serverReplyReceived, { approved: true });

    client2.disconnect();
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravityConfig parses daemon socket, url, and auto-start flags across platforms', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    AOD_ANTIGRAVITY_ENABLED: 'true',
    AOD_ANTIGRAVITY_DEDICATED: 'true',
    AOD_ANTIGRAVITY_COMMAND: '/opt/agy/bin/agy',
    AOD_ANTIGRAVITY_HOME: '/srv/aod/antigravity-home',
    AOD_ANTIGRAVITY_WORKSPACE: '/srv/aod/workspace',
    HOME: '/home/operator',
  };

  const cfg = antigravityConfig({
    ...baseEnv,
    AOD_ANTIGRAVITY_DAEMON_SOCKET: '/tmp/ag.sock',
    AOD_RUNTIME_DAEMON_AUTO_START: 'true',
  }, 'darwin');
  assert.ok(cfg);
  assert.equal(cfg.daemonSocket, '/tmp/ag.sock');
  assert.equal(cfg.daemonAutoStart, true);

  const winCfg = antigravityConfig({
    ...baseEnv,
    AOD_ANTIGRAVITY_COMMAND: 'C:\\Program Files\\agy\\agy.exe',
    AOD_ANTIGRAVITY_HOME: 'C:\\aod\\antigravity-home',
    AOD_ANTIGRAVITY_WORKSPACE: 'C:\\aod\\workspace',
    HOME: 'C:\\Users\\operator',
    AOD_ANTIGRAVITY_DAEMON_SOCKET: '\\\\.\\pipe\\aod-antigravity',
    AOD_ANTIGRAVITY_DAEMON_AUTO_START: 'true',
  }, 'win32');
  assert.ok(winCfg);
  assert.equal(winCfg.daemonSocket, '\\\\.\\pipe\\aod-antigravity');
  assert.equal(winCfg.daemonAutoStart, true);
});

test('parsePosixProcessGroupTable parses ps pid/pgid rows accurately', () => {
  const rows = parsePosixProcessGroupTable('  101   101\n  205   101\n invalid row\n  309   309\n');
  assert.deepEqual(rows, [
    { pid: 101, pgid: 101 },
    { pid: 205, pgid: 101 },
    { pid: 309, pgid: 309 },
  ]);
});

test('AodSelfUpdateService snapshot includes daemonStatus when getDaemonStatus is provided', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aod-self-update-daemon-'));
  try {
    const baseConfig = loadConfig({ HOME: dir });
    const svc = new AodSelfUpdateService({
      config: { ...baseConfig.selfUpdate, enabled: false, repoDir: dir },
      getDaemonStatus: () => [
        { runtime: 'codex', enabled: true, mode: 'daemon', autoStart: true, endpoint: '/tmp/codex.sock' },
        { runtime: 'antigravity', enabled: true, mode: 'daemon', endpoint: '/tmp/ag.sock' },
        { runtime: 'ghcp', enabled: true, mode: 'drain-resume' },
        { runtime: 'claude-code', enabled: false, mode: 'drain-resume' },
      ],
    });
    const snap = svc.snapshot();
    assert.equal(snap.daemonStatus?.length, 4);
    assert.equal(snap.daemonStatus?.[0]?.mode, 'daemon');
    assert.equal(snap.daemonStatus?.[0]?.autoStart, true);
    assert.equal(snap.daemonStatus?.[2]?.mode, 'drain-resume');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeDaemonBridge rejects oversized client frames without unbounded memory growth', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aod-runtime-oversized-'));
  const socketPath = path.join(dir, 'oversized.sock');
  const bridge = new RuntimeDaemonBridge({
    runtime: 'codex',
    endpoint: { kind: 'unix', socketPath },
    command: process.execPath,
    args: ['-e', MOCK_BIDIR_SCRIPT],
    cwd: dir,
    logger: () => {},
  });

  try {
    await bridge.start();
    const client = await connectRuntimeDaemon({ kind: 'unix', socketPath });
    let closed = false;
    client.on('error', () => { closed = true; });
    client.on('exit', () => { closed = true; });
    client.stdout.resume();
    const chunk = Buffer.alloc(1024 * 1024, 'a');
    for (let i = 0; i < 34; i += 1) {
      if (closed) break;
      if (!client.stdin.write(chunk)) {
        await new Promise<void>((resolve) => {
          const onDone = () => {
            client.stdin.off('drain', onDone);
            client.off('exit', onDone);
            client.off('error', onDone);
            resolve();
          };
          client.stdin.once('drain', onDone);
          client.once('exit', onDone);
          client.once('error', onDone);
        });
      }
    }
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (closed) {
          clearInterval(timer);
          resolve();
        }
      }, 20);
      setTimeout(() => {
        clearInterval(timer);
        resolve();
      }, 3_000);
    });
    assert.equal(closed, true, 'Expected daemon bridge to close client on oversized frame');
    client.disconnect();
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
