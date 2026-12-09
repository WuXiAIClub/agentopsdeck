import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../config.js';
import { CodexDaemonBridge, connectCodexDaemon, parseCodexDaemonEndpoint } from './daemon-bridge.js';

const MOCK_CODEX_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let initCount = 0;
const receivedResponses = [];
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg.method && msg.id !== undefined) {
    receivedResponses.push(msg);
    return;
  }
  if (msg.method === 'initialize') {
    initCount += 1;
    process.stdout.write(JSON.stringify({ id: msg.id, result: { serverPid: process.pid, initCount } }) + '\\n');
    return;
  }
  if (msg.method === 'ping/pid') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { pid: process.pid, initCount, receivedResponses } }) + '\\n');
    return;
  }
  if (msg.method === 'emit/delayed') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { scheduled: true } }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ method: 'turn/progress', params: { step: 'background-while-detached' } }) + '\\n');
    }, 40);
    return;
  }
  if (msg.method === 'emit/server-request') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { scheduled: true } }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ id: 'srv-req-1', method: 'item/commandExecution/requestApproval', params: { command: 'echo hi' } }) + '\\n');
    }, 40);
    return;
  }
});
`;

function readNextJsonLine(stream: NodeJS.ReadableStream, timeoutMs = 3_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for JSON line from daemon'));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        cleanup();
        resolve(JSON.parse(line) as Record<string, unknown>);
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
    };
    stream.on('data', onData);
  });
}

test('parseCodexDaemonEndpoint validates Unix socket paths and loopback TCP URLs', () => {
  assert.equal(parseCodexDaemonEndpoint(undefined, undefined), undefined);
  assert.deepEqual(parseCodexDaemonEndpoint('/tmp/codex.sock', undefined), { kind: 'unix', socketPath: '/tmp/codex.sock' });
  assert.deepEqual(parseCodexDaemonEndpoint(undefined, 'tcp://localhost:19991'), { kind: 'tcp', host: '127.0.0.1', port: 19991 });
  assert.throws(() => parseCodexDaemonEndpoint('relative.sock', undefined), /absolute path/);
  assert.throws(() => parseCodexDaemonEndpoint(undefined, 'http://127.0.0.1:19991'), /tcp:\/\//);
  assert.throws(() => parseCodexDaemonEndpoint(undefined, 'tcp://0.0.0.0:19991'), /loopback/);

  const dir = mkdtempSync(path.join(tmpdir(), 'aod-codex-daemon-cfg-'));
  try {
    const cfg = loadConfig({ HOME: dir, AOD_CODEX_DAEMON_SOCKET: path.join(dir, 'codex.sock') });
    assert.equal(cfg.codex.daemonSocket, path.join(dir, 'codex.sock'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CodexDaemonBridge keeps child alive across client disconnects, caches initialize, and replays buffered notifications', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aod-codex-daemon-'));
  const socketPath = path.join(dir, 'codex.sock');
  const bridge = new CodexDaemonBridge({
    endpoint: { kind: 'unix', socketPath },
    command: process.execPath,
    args: ['-e', MOCK_CODEX_SCRIPT],
    cwd: dir,
    logger: () => {},
  });
  try {
    await bridge.start();
    const firstPid = bridge.childPid;
    assert.ok(typeof firstPid === 'number' && firstPid > 0);

    const client1 = await connectCodexDaemon({ kind: 'unix', socketPath });
    const init1Promise = readNextJsonLine(client1.stdout);
    client1.stdin.write(`${JSON.stringify({ id: 1, method: 'initialize', params: {} })}\n`);
    const init1 = await init1Promise;
    assert.equal((init1.result as { serverPid: number }).serverPid, firstPid);
    assert.equal((init1.result as { initCount: number }).initCount, 1);
    client1.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);

    const delayedAckPromise = readNextJsonLine(client1.stdout);
    client1.stdin.write(`${JSON.stringify({ id: 2, method: 'emit/delayed', params: {} })}\n`);
    await delayedAckPromise;

    // Simulate Hub/AOD restart: client disconnects while child emits notification
    client1.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(bridge.isChildAlive, true);
    assert.equal(bridge.childPid, firstPid);

    // Reconnect as restarted AOD client: initialize is served from cache (initCount stays 1),
    // and buffered notification is replayed after initialized
    const client2 = await connectCodexDaemon({ kind: 'unix', socketPath });
    const init2Promise = readNextJsonLine(client2.stdout);
    client2.stdin.write(`${JSON.stringify({ id: 10, method: 'initialize', params: {} })}\n`);
    const init2 = await init2Promise;
    assert.equal((init2.result as { serverPid: number }).serverPid, firstPid);
    assert.equal((init2.result as { initCount: number }).initCount, 1);

    const replayedPromise = readNextJsonLine(client2.stdout);
    client2.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
    const replayed = await replayedPromise;
    assert.equal(replayed.method, 'turn/progress');
    assert.equal((replayed.params as { step: string }).step, 'background-while-detached');

    const pingPromise = readNextJsonLine(client2.stdout);
    client2.stdin.write(`${JSON.stringify({ id: 11, method: 'ping/pid', params: {} })}\n`);
    const ping = await pingPromise;
    assert.equal((ping.result as { pid: number }).pid, firstPid);
    assert.equal((ping.result as { initCount: number }).initCount, 1);

    client2.disconnect();
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CodexDaemonBridge buffers and replays unanswered server-initiated RPC requests across reconnects', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aod-codex-daemon-rpc-'));
  const socketPath = path.join(dir, 'codex.sock');
  const bridge = new CodexDaemonBridge({
    endpoint: { kind: 'unix', socketPath },
    command: process.execPath,
    args: ['-e', MOCK_CODEX_SCRIPT],
    cwd: dir,
    logger: () => {},
  });
  try {
    await bridge.start();

    const client1 = await connectCodexDaemon({ kind: 'unix', socketPath });
    const init1Promise = readNextJsonLine(client1.stdout);
    client1.stdin.write(`${JSON.stringify({ id: 1, method: 'initialize', params: {} })}\n`);
    await init1Promise;
    client1.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);

    const ackPromise = readNextJsonLine(client1.stdout);
    client1.stdin.write(`${JSON.stringify({ id: 2, method: 'emit/server-request', params: {} })}\n`);
    await ackPromise;

    // Disconnect before server-initiated request arrives
    client1.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 90));

    // Reconnect client2: should receive replayed server-initiated request after initialized
    const client2 = await connectCodexDaemon({ kind: 'unix', socketPath });
    const init2Promise = readNextJsonLine(client2.stdout);
    client2.stdin.write(`${JSON.stringify({ id: 10, method: 'initialize', params: {} })}\n`);
    await init2Promise;

    const replayedReqPromise = readNextJsonLine(client2.stdout);
    client2.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
    const replayedReq = await replayedReqPromise;
    assert.equal(replayedReq.id, 'srv-req-1');
    assert.equal(replayedReq.method, 'item/commandExecution/requestApproval');

    // Reply to the server-initiated request
    client2.stdin.write(`${JSON.stringify({ id: 'srv-req-1', result: { decision: 'accept' } })}\n`);

    const pingPromise = readNextJsonLine(client2.stdout);
    client2.stdin.write(`${JSON.stringify({ id: 11, method: 'ping/pid', params: {} })}\n`);
    const ping = await pingPromise;
    const responses = (ping.result as { receivedResponses: Array<{ id: string; result: { decision: string } }> }).receivedResponses;
    assert.equal(responses.length, 1);
    assert.equal(responses[0]?.id, 'srv-req-1');
    assert.equal(responses[0]?.result.decision, 'accept');
    client2.disconnect();

    // Reconnect client3: answered request must NOT be replayed again
    const client3 = await connectCodexDaemon({ kind: 'unix', socketPath });
    const init3Promise = readNextJsonLine(client3.stdout);
    client3.stdin.write(`${JSON.stringify({ id: 20, method: 'initialize', params: {} })}\n`);
    await init3Promise;
    client3.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);

    const ping3Promise = readNextJsonLine(client3.stdout);
    client3.stdin.write(`${JSON.stringify({ id: 21, method: 'ping/pid', params: {} })}\n`);
    const ping3 = await ping3Promise;
    assert.equal(ping3.id, 21);
    client3.disconnect();
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
