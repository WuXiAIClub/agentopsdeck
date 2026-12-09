import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { antigravityConfig } from './config.js';
import { AntigravityAcpClient } from './acp-client.js';
import { AntigravityDaemonBridge, connectAntigravityDaemon, parseAntigravityDaemonEndpoint, probeAntigravityDaemon } from './daemon-bridge.js';

const MOCK_ACP_SCRIPT = `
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
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
        serverPid: process.pid,
        initCount,
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'ag-session-1' },
    }) + '\\n');
    return;
  }
  if (msg.method === 'ping/state') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { pid: process.pid, initCount, receivedResponses },
    }) + '\\n');
    return;
  }
  if (msg.method === 'emit/delayed') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'ag-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'buffered-update' } } },
      }) + '\\n');
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 'perm-req-1',
        method: 'session/request_permission',
        params: { sessionId: 'ag-session-1', toolCall: { title: 'run_cmd' }, options: [{ optionId: 'allow-1', kind: 'allow_once' }] },
      }) + '\\n');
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
      reject(new Error('Timed out waiting for JSON line from Antigravity daemon'));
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

test('parseAntigravityDaemonEndpoint validates Unix socket paths and loopback TCP URLs', () => {
  assert.equal(parseAntigravityDaemonEndpoint(undefined, undefined), undefined);
  assert.deepEqual(parseAntigravityDaemonEndpoint('/tmp/ag.sock', undefined), { kind: 'unix', socketPath: '/tmp/ag.sock' });
  assert.deepEqual(parseAntigravityDaemonEndpoint(undefined, 'tcp://localhost:19992'), { kind: 'tcp', host: '127.0.0.1', port: 19992 });
  assert.throws(() => parseAntigravityDaemonEndpoint('relative.sock', undefined), /absolute path/);
  assert.throws(() => parseAntigravityDaemonEndpoint(undefined, 'http://127.0.0.1:19992'), /tcp:\/\//);
  assert.throws(() => parseAntigravityDaemonEndpoint(undefined, 'tcp://0.0.0.0:19992'), /loopback/);

  const dir = mkdtempSync(path.join(tmpdir(), 'aod-ag-daemon-cfg-'));
  try {
    const cfg = antigravityConfig({
      AOD_ANTIGRAVITY_ENABLED: 'true',
      AOD_ANTIGRAVITY_DEDICATED: 'true',
      AOD_ANTIGRAVITY_COMMAND: path.join(dir, 'bin', 'ag'),
      AOD_ANTIGRAVITY_HOME: path.join(dir, 'home'),
      AOD_ANTIGRAVITY_WORKSPACE: path.join(dir, 'workspace'),
      AOD_ANTIGRAVITY_DAEMON_SOCKET: path.join(dir, 'ag.sock'),
    });
    assert.equal(cfg?.daemonSocket, path.join(dir, 'ag.sock'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AntigravityDaemonBridge preserves ACP child across disconnects and replays buffered notifications and permission requests', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aod-ag-daemon-'));
  const socketPath = path.join(dir, 'ag.sock');
  const bridge = new AntigravityDaemonBridge({
    endpoint: { kind: 'unix', socketPath },
    command: process.execPath,
    args: ['-e', MOCK_ACP_SCRIPT],
    cwd: dir,
    logger: () => {},
  });
  try {
    await bridge.start();
    const firstPid = bridge.childPid;
    assert.ok(typeof firstPid === 'number' && firstPid > 0);
    assert.equal(await probeAntigravityDaemon({ kind: 'unix', socketPath }), true);

    const client1 = await connectAntigravityDaemon({ kind: 'unix', socketPath });
    const init1Promise = readNextJsonLine(client1.stdout);
    client1.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const init1 = await init1Promise;
    assert.equal((init1.result as { serverPid: number }).serverPid, firstPid);
    assert.equal((init1.result as { initCount: number }).initCount, 1);

    const ackPromise = readNextJsonLine(client1.stdout);
    client1.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'emit/delayed', params: {} })}\n`);
    await ackPromise;

    client1.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(bridge.isChildAlive, true);
    assert.equal(bridge.childPid, firstPid);

    const client2 = await connectAntigravityDaemon({ kind: 'unix', socketPath });
    const lines: Array<Record<string, unknown>> = [];
    let buffer = '';
    const gotThree = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Only got ${lines.length} lines`)), 3_000);
      const onData = (chunk: Buffer | string) => {
        buffer += chunk.toString('utf8');
        let idx = buffer.indexOf('\n');
        while (idx >= 0) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          if (line.trim()) lines.push(JSON.parse(line) as Record<string, unknown>);
          if (lines.length >= 3) {
            clearTimeout(timer);
            client2.stdout.off('data', onData);
            resolve();
            return;
          }
          idx = buffer.indexOf('\n');
        }
      };
      client2.stdout.on('data', onData);
    });
    client2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} })}\n`);
    await gotThree;

    assert.equal(lines[0]?.id, 10);
    assert.equal((lines[0]?.result as { initCount: number }).initCount, 1);
    assert.equal(lines[1]?.method, 'session/update');
    assert.equal(lines[2]?.id, 'perm-req-1');
    assert.equal(lines[2]?.method, 'session/request_permission');

    // Reply to the permission request
    client2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'perm-req-1', result: { outcome: { outcome: 'selected', optionId: 'allow-1' } } })}\n`);
    const pingPromise = readNextJsonLine(client2.stdout);
    client2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping/state', params: {} })}\n`);
    const ping = await pingPromise;
    const responses = (ping.result as { receivedResponses: Array<{ id: string }> }).receivedResponses;
    assert.equal(responses.length, 1);
    assert.equal(responses[0]?.id, 'perm-req-1');
    client2.disconnect();
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AntigravityAcpClient connects through AntigravityDaemonBridge when daemonSocket is configured', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aod-ag-acp-daemon-'));
  chmodSync(dir, 0o700);
  const binDir = path.join(dir, 'bin');
  const homeDir = path.join(dir, 'home');
  const workspaceDir = path.join(dir, 'workspace');
  const socketPath = path.join(dir, 'ag.sock');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  chmodSync(binDir, 0o700);
  chmodSync(homeDir, 0o700);
  chmodSync(workspaceDir, 0o700);
  for (const sub of ['config', 'cache', 'data', 'tmp']) {
    const subDir = path.join(homeDir, sub);
    mkdirSync(subDir, { recursive: true, mode: 0o700 });
    chmodSync(subDir, 0o700);
  }
  const fakeCmd = path.join(binDir, 'ag-mock');
  writeFileSync(fakeCmd, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  chmodSync(fakeCmd, 0o700);

  const bridge = new AntigravityDaemonBridge({
    endpoint: { kind: 'unix', socketPath },
    command: process.execPath,
    args: ['-e', MOCK_ACP_SCRIPT],
    cwd: workspaceDir,
    logger: () => {},
  });
  try {
    await bridge.start();
    const client = new AntigravityAcpClient({
      config: {
        command: fakeCmd,
        homeDirectory: homeDir,
        workspace: workspaceDir,
        startupTimeoutMs: 5_000,
        permissionMode: 'allow',
        daemonSocket: socketPath,
      },
      assertOwnership: () => {},
      update: () => {},
    });
    const handshake = await client.initialize();
    assert.equal(handshake.protocolVersion, 1);
    assert.equal(client.isUsingDaemon, true);
    const sessionId = await client.newSession();
    assert.equal(sessionId, 'ag-session-1');
    client.close();
    await client.finished;
    // Closing the AOD client must NOT kill the detached daemon's ACP child
    assert.equal(bridge.isChildAlive, true);
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
