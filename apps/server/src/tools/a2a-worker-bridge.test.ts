import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, link, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  A2A_TOOL_DELEGATE,
  A2A_TOOL_MANAGE,
  A2A_TOOL_PEERS,
  A2A_TOOL_SEND_INPUT,
  a2aToolNames,
  parseA2ADirectiveFallback,
  validA2AToolInput,
} from './a2a-tool-specs.js';
import {
  A2A_LOOPBACK_PATH,
  handleA2AMcpJsonRpcMessage,
  isLoopbackA2AEndpoint,
  loadWorkerA2ATools,
  writeA2ALeaseFile,
  type A2ALeaseFileDocument,
} from './a2a-worker-bridge.js';

const VALID_TOKEN = `aod_a2a_${'A'.repeat(43)}`;

function makeLeaseDoc(overrides: Partial<A2ALeaseFileDocument> = {}): A2ALeaseFileDocument {
  return {
    runtime: 'codex',
    sessionId: 'sess-123',
    credential: {
      endpoint: `http://127.0.0.1:43123${A2A_LOOPBACK_PATH}`,
      token: VALID_TOKEN,
      authorityEpoch: 7,
      parentHubSessionId: 'parent-456',
      expiresAt: Date.now() + 60_000,
    },
    ...overrides,
  };
}

test('validA2AToolInput validates all 4 A2A tool schemas strictly', () => {
  assert.equal(validA2AToolInput(A2A_TOOL_PEERS, {}), true);
  assert.equal(validA2AToolInput(A2A_TOOL_PEERS, { extra: 1 }), false);

  assert.equal(validA2AToolInput(A2A_TOOL_DELEGATE, {
    mode: 'subagent',
    targetRuntime: 'antigravity',
    role: 'Researcher',
    goal: 'Find the root cause',
    wait: true,
    transferPaths: ['apps/server/src/index.ts'],
  }), true);
  assert.equal(validA2AToolInput(A2A_TOOL_DELEGATE, {
    mode: 'subagent',
    targetRuntime: 'antigravity',
    role: 'Researcher',
    goal: '',
  }), false);
  assert.equal(validA2AToolInput(A2A_TOOL_DELEGATE, {
    mode: 'subagent',
    targetRuntime: 'antigravity',
    role: 'Researcher',
    goal: 'Check path',
    transferPaths: ['../secret.env'],
  }), false);
  assert.equal(validA2AToolInput(A2A_TOOL_DELEGATE, {
    mode: 'subagent',
    targetRuntime: 'antigravity',
    role: 'Researcher',
    goal: 'Check unknown key',
    unknownField: true,
  }), false);
  assert.equal(validA2AToolInput(A2A_TOOL_DELEGATE, {
    mode: 'subagent',
    targetRuntime: 'antigravity',
    role: 'x'.repeat(81),
    goal: 'Too long role',
  }), false);

  assert.equal(validA2AToolInput(A2A_TOOL_SEND_INPUT, {
    taskId: 'task-1',
    message: 'Continue with tests',
  }), true);
  assert.equal(validA2AToolInput(A2A_TOOL_SEND_INPUT, {
    taskId: 'task-1',
    message: '   ',
  }), false);

  assert.equal(validA2AToolInput(A2A_TOOL_MANAGE, {
    taskId: 'task-1',
    action: 'status',
  }), true);
  assert.equal(validA2AToolInput(A2A_TOOL_MANAGE, {
    taskId: 'task-1',
    action: 'delete',
  }), false);
});

test('parseA2ADirectiveFallback parses valid blocks, skips malformed, and caps at 4', () => {
  const blocks = [
    '```aod-a2a\n{"tool":"aod_project_peers","input":{}}\n```',
    '```aod-a2a\n{not json}\n```',
    '```aod-a2a\n{"tool":"aod_manage_subagent","input":{"taskId":"t1","action":"status"}}\n```',
    '```aod-a2a\n{"tool":"aod_manage_subagent","input":{"taskId":"t2","action":"cancel"}}\n```',
    '```aod-a2a\n{"tool":"aod_manage_subagent","input":{"taskId":"t3","action":"close"}}\n```',
    '```aod-a2a\n{"tool":"aod_manage_subagent","input":{"taskId":"t4","action":"status"}}\n```',
  ].join('\n');

  const parsed = parseA2ADirectiveFallback(blocks);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0]?.tool, A2A_TOOL_PEERS);
  assert.equal(parsed[1]?.input.taskId, 't1');
  assert.equal(parsed[3]?.input.taskId, 't3');
});

test('isLoopbackA2AEndpoint accepts loopback HTTP on exact path and rejects others', () => {
  assert.equal(isLoopbackA2AEndpoint(`http://127.0.0.1:43123${A2A_LOOPBACK_PATH}`), true);
  assert.equal(isLoopbackA2AEndpoint(`http://[::1]:43123${A2A_LOOPBACK_PATH}`), true);
  assert.equal(isLoopbackA2AEndpoint(`http://localhost:43123${A2A_LOOPBACK_PATH}`), true);

  assert.equal(isLoopbackA2AEndpoint(`http://example.com:43123${A2A_LOOPBACK_PATH}`), false);
  assert.equal(isLoopbackA2AEndpoint(`https://127.0.0.1:43123${A2A_LOOPBACK_PATH}`), false);
  assert.equal(isLoopbackA2AEndpoint('http://127.0.0.1:43123/wrong/path'), false);
  const withUserInfo = new URL(`http://127.0.0.1:43123${A2A_LOOPBACK_PATH}`);
  withUserInfo.username = 'u';
  withUserInfo.password = 'p';
  assert.equal(isLoopbackA2AEndpoint(withUserInfo.href), false);
  assert.equal(isLoopbackA2AEndpoint(`http://127.0.0.1:43123${A2A_LOOPBACK_PATH}?x=1`), false);
});

test('loadWorkerA2ATools enforces directory and lease file security invariants', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aod-a2a-sec-'));
  try {
    const doc = makeLeaseDoc();
    const leasePath = await writeA2ALeaseFile(dir, doc);

    // Reject non-0o700 directory
    await chmod(dir, 0o755);
    await assert.rejects(() => loadWorkerA2ATools(dir, 'codex', 'sess-123', () => true));
    await chmod(dir, 0o700);

    // Reject non-0o600 lease file
    await chmod(leasePath, 0o644);
    await assert.rejects(() => loadWorkerA2ATools(dir, 'codex', 'sess-123', () => true));
    await chmod(leasePath, 0o600);

    // Reject hardlinked lease file (nlink > 1)
    const hardlinkPath = join(dir, 'hardlink.json');
    await link(leasePath, hardlinkPath);
    await assert.rejects(() => loadWorkerA2ATools(dir, 'codex', 'sess-123', () => true));
    await rm(hardlinkPath);

    // Reject symlink lease file
    const symDir = await mkdtemp(join(tmpdir(), 'aod-a2a-sym-'));
    try {
      await chmod(symDir, 0o700);
      await symlink(leasePath, join(symDir, 'a2a-codex-sess-123.json'));
      await assert.rejects(() => loadWorkerA2ATools(symDir, 'codex', 'sess-123', () => true));
    } finally {
      await rm(symDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadWorkerA2ATools sends auth headers and enforces double active() check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aod-a2a-auth-'));
  try {
    const doc = makeLeaseDoc();
    await writeA2ALeaseFile(dir, doc);

    let capturedAuth: string | null = null;
    let capturedEpoch: string | null = null;
    let isActive = true;
    let revokeOnFetch = false;

    const fetcher: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      capturedAuth = headers.get('authorization');
      capturedEpoch = headers.get('x-aod-authority-epoch');
      if (revokeOnFetch) isActive = false;
      return new Response(JSON.stringify({ peers: [{ runtime: 'antigravity' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const bridge = await loadWorkerA2ATools(dir, 'codex', 'sess-123', () => isActive, fetcher);
    assert.ok(bridge);

    // Happy path
    const okResult = await bridge.invoke(A2A_TOOL_PEERS, {});
    assert.deepEqual(okResult, { peers: [{ runtime: 'antigravity' }] });
    assert.equal(capturedAuth, `Bearer ${VALID_TOKEN}`);
    assert.equal(capturedEpoch, '7');

    // Revoked during in-flight request -> uncertain error, no stale result
    revokeOnFetch = true;
    const inFlightRevoked = await bridge.invoke(A2A_TOOL_PEERS, {});
    assert.equal(inFlightRevoked.uncertain, true);
    assert.equal(typeof inFlightRevoked.error, 'string');

    // Already revoked before request -> denied without uncertain flag
    const preRevoked = await bridge.invoke(A2A_TOOL_PEERS, {});
    assert.equal(preRevoked.uncertain, undefined);
    assert.equal(typeof preRevoked.error, 'string');

    bridge.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('handleA2AMcpJsonRpcMessage handles initialize, tools/list, and tools/call', async () => {
  const calls: Array<{ name: string; input: unknown }> = [];
  const bridge = {
    async invoke(name: string, input: unknown) {
      calls.push({ name, input });
      return { ok: true, peers: [] };
    },
  };

  const init = await handleA2AMcpJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' }, bridge);
  assert.equal((init?.result as { serverInfo?: { name?: string } })?.serverInfo?.name, 'agentopsdeck-a2a');

  const list = await handleA2AMcpJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, bridge);
  const tools = (list?.result as { tools: Array<{ name: string }> }).tools;
  assert.deepEqual(tools.map(t => t.name), [...a2aToolNames]);

  const call = await handleA2AMcpJsonRpcMessage({
    jsonrpc: '2.0',
    id: 'call-1',
    method: 'tools/call',
    params: { name: A2A_TOOL_PEERS, arguments: {} },
  }, bridge);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, A2A_TOOL_PEERS);
  assert.equal((call?.result as { isError: boolean }).isError, false);

  const notif = await handleA2AMcpJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, bridge);
  assert.equal(notif, undefined);
});
