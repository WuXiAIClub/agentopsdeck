import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentRuntime, SessionSummary } from '@agentopsdeck/shared';
import { isSessionActivelyRunning, shouldEmitTokenGrowthFx } from './token-growth-fx.js';

function runtimeFixture(phase: AgentRuntime['phase']): AgentRuntime {
  return { phase, connection: 'connected', sync: 'current', lastEventAt: Date.now() };
}

function sessionFixture(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionKey: 'local:test',
    agentId: 'codex',
    title: 'Test Session',
    status: 'idle',
    ...overrides,
  } as SessionSummary;
}

test('completed or idle sessions are not treated as actively running', () => {
  assert.equal(isSessionActivelyRunning(sessionFixture({ status: 'idle', runtime: runtimeFixture('completed') })), false);
  assert.equal(isSessionActivelyRunning(sessionFixture({ status: 'idle', runtime: runtimeFixture('finalizing') })), false);
  assert.equal(isSessionActivelyRunning(sessionFixture({ status: 'idle' })), false);
  assert.equal(isSessionActivelyRunning(sessionFixture({ status: 'running', runtime: runtimeFixture('running') })), true);
  assert.equal(isSessionActivelyRunning(sessionFixture({ status: 'running', runtime: runtimeFixture('waiting') })), true);
});

test('token growth particle FX never triggers on completed/idle sessions or hidden tabs', () => {
  assert.equal(shouldEmitTokenGrowthFx({
    initialized: true,
    loading: false,
    sessionActive: false,
    wasSessionActive: false,
    delta: 500,
    countIncreased: true,
    reducedMotion: false,
    documentHidden: false,
  }), false);

  assert.equal(shouldEmitTokenGrowthFx({
    initialized: true,
    loading: false,
    sessionActive: true,
    wasSessionActive: true,
    delta: 500,
    countIncreased: true,
    reducedMotion: false,
    documentHidden: true,
  }), false);

  assert.equal(shouldEmitTokenGrowthFx({
    initialized: true,
    loading: false,
    sessionActive: true,
    wasSessionActive: true,
    delta: 250,
    countIncreased: true,
    reducedMotion: false,
    documentHidden: false,
  }), true);

  assert.equal(shouldEmitTokenGrowthFx({
    initialized: true,
    loading: false,
    sessionActive: false,
    wasSessionActive: true,
    delta: 250,
    countIncreased: true,
    reducedMotion: false,
    documentHidden: false,
  }), true);
});
