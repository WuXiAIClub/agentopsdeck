import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { SessionSummary } from '@agentopsdeck/shared';
import { isSessionActiveForDrain } from './async-connector-surface.js';
import { registerAsyncRuntimeHttp } from './async-runtime-http.js';

function baseSession(overrides: Partial<SessionSummary> & Pick<SessionSummary, 'sessionKey' | 'source'>): SessionSummary {
  return {
    agentId: overrides.source ?? 'default',
    title: overrides.sessionKey,
    status: 'idle',
    hasActiveRun: false,
    lastActiveAt: 1,
    ...overrides,
  };
}

test('isSessionActiveForDrain accurately handles codex, ghcp, and antigravity states', () => {
  // Codex: active phases drain; stale unknown (even with hasActiveRun=true) does not deadlock drain.
  assert.equal(isSessionActiveForDrain(baseSession({
    sessionKey: 'codex:starting',
    source: 'codex',
    status: 'running',
    hasActiveRun: true,
    runtime: { phase: 'starting', connection: 'connected', sync: 'current', lastEventAt: 1 },
  })), true);
  assert.equal(isSessionActiveForDrain(baseSession({
    sessionKey: 'codex:waiting-approval',
    source: 'codex',
    status: 'waiting',
    hasActiveRun: true,
    runtime: { phase: 'waiting', connection: 'connected', sync: 'current', lastEventAt: 1 },
  })), true);
  assert.equal(isSessionActiveForDrain(baseSession({
    sessionKey: 'codex:stale-unknown',
    source: 'codex',
    status: 'unknown',
    hasActiveRun: true,
    runtime: { phase: 'unknown', connection: 'connected', sync: 'current', lastEventAt: 1 },
  })), false);

  // GHCP: starting/running/finalizing drain; completed/unknown do not.
  assert.equal(isSessionActiveForDrain(baseSession({
    sessionKey: 'ghcp:running',
    source: 'ghcp',
    status: 'running',
    hasActiveRun: true,
    runtime: { phase: 'running', connection: 'connected', sync: 'current', lastEventAt: 1 },
  })), true);
  assert.equal(isSessionActiveForDrain(baseSession({
    sessionKey: 'ghcp:finalizing',
    source: 'ghcp',
    status: 'running',
    hasActiveRun: true,
    runtime: { phase: 'finalizing', connection: 'connected', sync: 'current', lastEventAt: 1 },
  })), true);
  assert.equal(isSessionActiveForDrain(baseSession({
    sessionKey: 'ghcp:unknown',
    source: 'ghcp',
    status: 'unknown',
    hasActiveRun: false,
    runtime: { phase: 'unknown', connection: 'connected', sync: 'current', lastEventAt: 1 },
  })), false);

  // Antigravity: active turns drain; parked quotaWait does not block restarts for hours.
  assert.equal(isSessionActiveForDrain(baseSession({
    sessionKey: 'antigravity:running',
    source: 'antigravity',
    status: 'running',
    hasActiveRun: true,
    runtime: { phase: 'running', connection: 'connected', sync: 'current', lastEventAt: 1 },
  })), true);
  assert.equal(isSessionActiveForDrain(baseSession({
    sessionKey: 'antigravity:quota-wait',
    source: 'antigravity',
    status: 'waiting',
    hasActiveRun: false,
    runtime: { phase: 'waiting', connection: 'connected', sync: 'current', lastEventAt: 1 },
    quotaWait: {
      kind: 'weekly_reserve',
      detectedAt: 1,
      retryAt: 100_000,
      retryAfterMs: 99_999,
      reason: 'Weekly quota reserve active',
      autoRetry: true,
    },
  })), false);
});

test('registerAsyncRuntimeHttp drain gate blocks new turns/creates/compacts across codex, ghcp, and antigravity while allowing controls', async () => {
  let draining = true;
  const app = new Hono();
  const runtime = registerAsyncRuntimeHttp(app, 'node_test_drain', {
    available: () => true,
    draining: () => draining,
  });
  app.all('/api/connector/v1/*', c => c.json({ ok: true, passed: true }));

  const req = (method: string, path: string, body?: unknown) => app.request(path, {
    method,
    headers: {
      'x-aod-protocol': '1',
      'x-aod-node-id': 'node_test_drain',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  try {
    // Reject new messages for antigravity, codex, and ghcp while draining.
    for (const key of ['antigravity:s1', 'codex:s1', 'ghcp:s1']) {
      const res = await req('POST', `/api/connector/v1/sessions/${encodeURIComponent(key)}/messages`, { message: 'hello' });
      assert.equal(res.status, 503, `expected 503 for ${key}`);
      assert.deepEqual(await res.json(), { error: 'server_draining', draining: true });
    }

    // Codex treats /status as a normal prompt, so drain gate must block it on Codex.
    const codexStatus = await req('POST', `/api/connector/v1/sessions/${encodeURIComponent('codex:s1')}/messages`, { message: '/status' });
    assert.equal(codexStatus.status, 503);

    // Non-Codex /status and all /stop controls remain allowed during drain.
    assert.equal((await req('POST', `/api/connector/v1/sessions/${encodeURIComponent('codex:s1')}/messages`, { message: '/stop' })).status, 200);
    assert.equal((await req('POST', `/api/connector/v1/sessions/${encodeURIComponent('ghcp:s1')}/messages`, { message: '/stop' })).status, 200);
    assert.equal((await req('POST', `/api/connector/v1/sessions/${encodeURIComponent('antigravity:s1')}/messages`, { message: '/stop' })).status, 200);
    assert.equal((await req('POST', `/api/connector/v1/sessions/${encodeURIComponent('antigravity:s1')}/messages`, { message: '/status' })).status, 200);
    assert.equal((await req('POST', `/api/connector/v1/sessions/${encodeURIComponent('ghcp:s1')}/messages`, { message: '/status' })).status, 200);

    // Reject new session creation and compaction across runtimes.
    for (const agent of ['codex', 'ghcp', 'antigravity']) {
      assert.equal((await req('POST', `/api/connector/v1/agents/${agent}/sessions`, {})).status, 503);
    }
    assert.equal((await req('POST', `/api/connector/v1/sessions/${encodeURIComponent('ghcp:s1')}/compact`, {})).status, 503);

    // Reads, recovery, interactions, and queue cancels stay reachable.
    assert.equal((await req('GET', `/api/connector/v1/sessions/${encodeURIComponent('codex:s1')}/messages`)).status, 200);
    assert.equal((await req('POST', `/api/connector/v1/sessions/${encodeURIComponent('antigravity:s1')}/recovery`, {})).status, 200);
    assert.equal((await req('POST', `/api/connector/v1/sessions/${encodeURIComponent('codex:s1')}/interactions/i1`, {})).status, 200);
    assert.equal((await req('DELETE', `/api/connector/v1/sessions/${encodeURIComponent('ghcp:s1')}/queue/q1`)).status, 200);

    // Once drain lifts, ordinary sends flow through again.
    draining = false;
    assert.equal((await req('POST', `/api/connector/v1/sessions/${encodeURIComponent('codex:s1')}/messages`, { message: 'hello' })).status, 200);
    assert.equal((await req('POST', `/api/connector/v1/agents/ghcp/sessions`, {})).status, 200);
  } finally {
    await runtime.close();
  }
});
