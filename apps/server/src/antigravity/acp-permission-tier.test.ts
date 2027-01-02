import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAntigravityA2AMcpServers,
  handleAcpPermissionRequest,
} from './acp-client.js';

const sampleParams = {
  sessionId: 'agy-sess-1',
  toolCall: { tool: 'run_command', command: 'rm -rf /tmp/outside' },
  options: [
    { optionId: 'opt-once', kind: 'allow_once' },
    { optionId: 'opt-always', kind: 'allow_always' },
    { optionId: 'opt-deny', kind: 'reject_once' },
  ],
};

test('handleAcpPermissionRequest enforces read-only, workspace-auto bubbling, and full-auto tiers', async () => {
  // 1. read-only: always cancels without invoking operator callback
  let asked = false;
  const ro = await handleAcpPermissionRequest(sampleParams, 'read-only', async () => {
    asked = true;
    return 'allow-once';
  });
  assert.deepEqual(ro, { outcome: { outcome: 'cancelled' } });
  assert.equal(asked, false);

  // 2. full-auto: selects allow_once immediately
  const fa = await handleAcpPermissionRequest(sampleParams, 'full-auto');
  assert.deepEqual(fa, { outcome: { outcome: 'selected', optionId: 'opt-once' } });

  // 3. workspace-auto without operator handler fails closed (cancelled)
  const waNoHandler = await handleAcpPermissionRequest(sampleParams, 'workspace-auto');
  assert.deepEqual(waNoHandler, { outcome: { outcome: 'cancelled' } });

  // 4. workspace-auto bubbles out-of-bounds permission requests to human operator
  let capturedToolCall: Record<string, unknown> | undefined;
  const waAllow = await handleAcpPermissionRequest(sampleParams, 'workspace-auto', async (prompt) => {
    capturedToolCall = prompt.toolCall;
    return 'allow-once';
  });
  assert.deepEqual(waAllow, { outcome: { outcome: 'selected', optionId: 'opt-once' } });
  assert.deepEqual(capturedToolCall, sampleParams.toolCall);

  const waDeny = await handleAcpPermissionRequest(sampleParams, 'workspace-auto', async () => 'deny');
  assert.deepEqual(waDeny, { outcome: { outcome: 'cancelled' } });

  // 5. Operator prompt exception fails closed
  const waThrow = await handleAcpPermissionRequest(sampleParams, 'workspace-auto', async () => {
    throw new Error('operator disconnected');
  });
  assert.deepEqual(waThrow, { outcome: { outcome: 'cancelled' } });
});

test('buildAntigravityA2AMcpServers injects stdio bridge with empty env (zero secret exposure)', () => {
  assert.deepEqual(buildAntigravityA2AMcpServers(undefined), []);
  const servers = buildAntigravityA2AMcpServers('/tmp/private-a2a/a2a-antigravity-sess.json');
  assert.equal(servers.length, 1);
  assert.equal(servers[0]!.name, 'agentopsdeck_a2a');
  assert.equal(servers[0]!.command, process.execPath);
  assert.deepEqual(servers[0]!.env, []);
  assert.equal(servers[0]!.args.at(-1), '/tmp/private-a2a/a2a-antigravity-sess.json');
  assert.match(servers[0]!.args.at(-2)!, /a2a-mcp-stdio-entry\.(ts|js)$/);
});
