import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { formatQuotaCountdown, parseAntigravityQuotaWait } from '@agentopsdeck/shared';
import { AntigravityQuotaRetryManager } from './quota-retry.js';
import { AntigravityOwnedRuntime } from './sdk-runtime.js';
import { loadConfig } from '../config.js';
import { ConnectorUserStore } from '../connector/connector-user-store.js';
import { DeckStore } from '../projection/deck-store.js';
import { sdkSessionView } from '../connector/sdk-session-view.js';
import { DatabaseSync } from 'node:sqlite';
import { SdkExecutionJournal } from '../connector/sdk-execution-journal.js';
import { TurnQueue } from '../commands/turn-queue.js';
import { CopilotTranscriptStore } from '../copilot/transcript-store.js';
import { AntigravitySessionProjection } from '../copilot/session-projection.js';

test('parseAntigravityQuotaWait parses individual quota reset duration messages accurately', () => {
  const now = 1_700_000_000_000;
  const parsed = parseAntigravityQuotaWait(
    '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h9m53s.',
    now,
  );
  assert.ok(parsed);
  const expectedMs = ((3 * 60 + 9) * 60 + 53) * 1_000;
  assert.equal(parsed.retryAfterMs, expectedMs);
  assert.equal(parsed.retryAt, now + expectedMs);
  assert.equal(parsed.rawDuration, '3h9m53s');
  assert.equal(parsed.autoRetry, true);

  const minutesOnly = parseAntigravityQuotaWait('Quota reached. Retry in 12m 5s', now);
  assert.ok(minutesOnly);
  assert.equal(minutesOnly.retryAfterMs, (12 * 60 + 5) * 1_000);

  assert.equal(parseAntigravityQuotaWait('Hello! Everything completed successfully.', now), undefined);
  assert.equal(parseAntigravityQuotaWait('Individual quota reached with no timer.', now), undefined);

  // Linear-time guard against pathological inputs (CodeQL polynomial ReDoS defense)
  assert.equal(parseAntigravityQuotaWait(`Quota reached. Resets in ${'0'.repeat(50_000)}`, now), undefined);
  assert.equal(parseAntigravityQuotaWait(`Quota reached. Resets in 5m${'\t'.repeat(50_000)}`, now)?.retryAfterMs, 300_000);
});

test('formatQuotaCountdown renders readable countdown strings', () => {
  assert.equal(formatQuotaCountdown(((3 * 60 + 9) * 60 + 53) * 1_000), '3h 09m 53s');
  assert.equal(formatQuotaCountdown((5 * 60 + 4) * 1_000), '5m 04s');
  assert.equal(formatQuotaCountdown(9_000), '9s');
});

test('AntigravityQuotaRetryManager schedules auto-continuation and supports cancellation', async () => {
  const changes: string[] = [];
  const manager = new AntigravityQuotaRetryManager({ onChange: key => changes.push(key) });
  try {
    const resumed: Array<{ key: string; prompt: string }> = [];
    const now = Date.now();
    manager.schedule(
      'antigravity:sess-1',
      { retryAt: now + 40, retryAfterMs: 40, detectedAt: now, reason: 'Quota reached', rawDuration: '1s', autoRetry: true },
      'Continue work',
      (key, prompt) => { resumed.push({ key, prompt }); },
    );
    assert.ok(manager.get('antigravity:sess-1'));
    await delay(90);
    assert.deepEqual(resumed, [{ key: 'antigravity:sess-1', prompt: 'Continue work' }]);
    assert.equal(manager.get('antigravity:sess-1'), undefined);

    const cancelledResumes: string[] = [];
    const now2 = Date.now();
    manager.schedule(
      'antigravity:sess-2',
      { retryAt: now2 + 80, retryAfterMs: 80, detectedAt: now2, reason: 'Quota reached', autoRetry: true },
      'Should cancel',
      key => { cancelledResumes.push(key); },
    );
    assert.equal(manager.cancel('antigravity:sess-2'), true);
    assert.equal(manager.get('antigravity:sess-2'), undefined);
    await delay(120);
    assert.deepEqual(cancelledResumes, []);
    assert.ok(changes.includes('antigravity:sess-1'));
    assert.ok(changes.includes('antigravity:sess-2'));
  } finally {
    manager.close();
  }
});

test('sdkSessionView exposes Antigravity messageCount, compactionCount, cumulative tokens, and quotaWait waiting status', () => {
  const quotaWait = {
    retryAt: 1_700_003_600_000,
    retryAfterMs: 3_600_000,
    detectedAt: 1_700_000_000_000,
    reason: 'Individual quota reached · resets in 1h',
    rawDuration: '1h',
    autoRetry: true,
  };
  const summary = sdkSessionView(
    'antigravity',
    {
      key: 'antigravity:session-metrics',
      nativeSessionId: 'native-1',
      title: 'AGY Metrics',
      createdAt: 1_700_000_000_000,
      nativeState: 'ready',
      metrics: {
        executionId: 'exec-1',
        sequence: 3,
        compactionCount: 2,
        context: { used: 18_400, limit: 1_048_576, basis: 'native-context' },
        usage: { scope: 'last-turn', inputTokens: 1200, outputTokens: 350 },
        totals: { inputTokens: 9800, outputTokens: 2450, totalTokens: 12250 },
      },
    },
    undefined,
    true,
    { messageCount: 14, quotaWait },
  );
  assert.equal(summary.status, 'waiting');
  assert.equal(summary.runtime?.phase, 'waiting');
  assert.equal(summary.runtime?.threadActivity, 'waiting');
  assert.deepEqual(summary.quotaWait, quotaWait);
  assert.equal(summary.messageCount, 14);
  assert.equal(summary.compactionCount, 2);
  assert.equal(summary.inputTokens, 9800);
  assert.equal(summary.outputTokens, 2450);
  assert.equal(summary.totalTokens, 12250);
  assert.equal(summary.contextUsedTokens, 18_400);
  assert.equal(summary.contextTokens, 1_048_576);
});

test('sdkSessionView keeps idle/completed sessions idle under account-level weekly_reserve quota guard', () => {
  const weeklyGuard = {
    kind: 'weekly_reserve' as const,
    retryAt: 1_700_086_400_000,
    retryAfterMs: 86_400_000,
    detectedAt: 1_700_005_000_000,
    reason: 'Weekly quota reserve active (25% reserved, 22.4% remaining)',
    rawDuration: '1d',
    autoRetry: false,
  };
  const idleSummary = sdkSessionView(
    'antigravity',
    {
      key: 'antigravity:session-idle',
      nativeSessionId: 'native-2',
      title: 'Idle Session',
      createdAt: 1_700_000_000_000,
      nativeState: 'ready',
    },
    undefined,
    true,
    { quotaWait: weeklyGuard },
  );
  assert.equal(idleSummary.status, 'idle');
  assert.equal(idleSummary.runtime, undefined);
  assert.deepEqual(idleSummary.quotaWait, weeklyGuard);

  const completedSummary = sdkSessionView(
    'antigravity',
    {
      key: 'antigravity:session-done',
      nativeSessionId: 'native-3',
      title: 'Done Session',
      createdAt: 1_700_000_000_000,
      nativeState: 'ready',
    },
    {
      id: 'turn-1',
      key: 'antigravity:session-done',
      epoch: 'epoch-1',
      nativeSessionId: 'native-3',
      members: ['msg-1'],
      nativeMode: 'resume',
      kind: 'message',
      phase: 'completed',
      outcome: 'completed',
      stopRequested: false,
      createdAt: 1_700_000_001_000,
      updatedAt: 1_700_000_002_000,
    },
    true,
    { quotaWait: weeklyGuard },
  );
  assert.equal(completedSummary.status, 'idle');
  assert.equal(completedSummary.runtime?.phase, 'completed');
  assert.equal(completedSummary.runtime?.threadActivity, 'idle');
  assert.equal(completedSummary.runtime?.lastEventAt, 1_700_000_002_000);
  assert.deepEqual(completedSummary.quotaWait, weeklyGuard);
});

test('sdkSessionView advances lastActiveAt and runtime.lastEventAt during active tool loops without altering settled runs', () => {
  const session = {
    key: 'antigravity:tool-loop',
    nativeSessionId: 'native-loop',
    title: 'AGY Tool Loop',
    createdAt: 1_700_000_000_000,
    nativeState: 'ready' as const,
  };
  const runningExecution = {
    id: 'exec-loop-1',
    key: session.key,
    nativeSessionId: session.nativeSessionId,
    kind: 'message' as const,
    epoch: 'epoch-1',
    phase: 'running' as const,
    nativeMode: 'resume' as const,
    members: ['m1'],
    stopRequested: false,
    createdAt: 1_700_000_001_000,
    updatedAt: 1_700_000_002_000,
  };
  const activeSummary = sdkSessionView('antigravity', session, runningExecution, true, {
    lastActivityAt: 1_700_000_180_000,
  });
  assert.equal(activeSummary.hasActiveRun, true);
  assert.equal(activeSummary.lastActiveAt, 1_700_000_180_000);
  assert.equal(activeSummary.runtime?.lastEventAt, 1_700_000_180_000);
  assert.equal(activeSummary.runStartedAt, 1_700_000_001_000);

  const settledSummary = sdkSessionView(
    'antigravity',
    session,
    { ...runningExecution, phase: 'completed', updatedAt: 1_700_000_190_000 },
    true,
    { lastActivityAt: 1_700_000_250_000 },
  );
  assert.equal(settledSummary.hasActiveRun, false);
  assert.equal(settledSummary.lastActiveAt, 1_700_000_190_000);
  assert.equal(settledSummary.runtime?.lastEventAt, 1_700_000_190_000);
  assert.equal(settledSummary.runCompletedAt, 1_700_000_190_000);
});

test('CopilotTranscriptStore and AntigravitySessionProjection refresh lastEventAt on tool appends and streams', () => {
  const db = new DatabaseSync(':memory:');
  try {
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const turns = new TurnQueue(db);
    const journal = new SdkExecutionJournal(db, 'antigravity', now);
    const transcript = new CopilotTranscriptStore(db, now, 'antigravity');
    const upserts: Array<{ lastActiveAt?: number | undefined; lastEventAt?: number | undefined }> = [];
    const projection = new AntigravitySessionProjection(
      { antigravityJournal: journal, antigravityTranscript: transcript },
      {
        upsertSession: summary => {
          upserts.push({ lastActiveAt: summary.lastActiveAt, lastEventAt: summary.runtime?.lastEventAt });
        },
        replaceMessages: () => {},
        removeSession: () => true,
      },
    );

    const key = 'antigravity:live-loop';
    journal.create({ key, nativeSessionId: 'native-live-loop', title: 'Live Loop', createdAt: clock });
    turns.enqueue('antigravity', { id: 'msg-1', sessionKey: key, createdAt: clock, payload: { text: 'run long tool loop', actorId: 'owner' } });
    const ref = { key, id: 'exec-live-1', epoch: 'epoch-1' };
    clock = 1_700_000_001_000;
    journal.begin(ref, ['msg-1'], turns);
    clock = 1_700_000_002_000;
    journal.acknowledge(ref, 'req-1', turns);
    projection.publishSummary(key, true);
    assert.equal(upserts.at(-1)?.lastEventAt, 1_700_000_002_000);

    clock = 1_700_000_065_000;
    transcript.append(ref, {
      nativeEventId: 'evt-tool-call-1',
      role: 'tool',
      toolPhase: 'call',
      toolCallId: 'tc-1',
      toolName: 'run_command',
      text: 'run_command',
      truncated: false,
      createdAt: clock,
    });
    assert.equal(transcript.lastActivityAt(key), 1_700_000_065_000);
    projection.publishSummary(key, true);
    assert.equal(upserts.at(-1)?.lastActiveAt, 1_700_000_065_000);
    assert.equal(upserts.at(-1)?.lastEventAt, 1_700_000_065_000);

    clock = 1_700_000_120_000;
    assert.equal(transcript.updateStream(ref, { messageId: 'stream-1', text: 'Working...', truncated: false }), true);
    assert.equal(transcript.lastActivityAt(key), 1_700_000_120_000);
    projection.publishSummary(key, true);
    assert.equal(upserts.at(-1)?.lastActiveAt, 1_700_000_120_000);
    assert.equal(upserts.at(-1)?.lastEventAt, 1_700_000_120_000);
  } finally {
    db.close();
  }
});

test('AntigravityQuotaRetryManager catches synchronous throws from onChange and onResume inside timer callbacks', async () => {
  let changeCalls = 0;
  let resumeCalls = 0;
  const uncaught: Error[] = [];
  const onUncaught = (err: Error) => { uncaught.push(err); };
  process.on('uncaughtException', onUncaught);
  const manager = new AntigravityQuotaRetryManager({
    onChange: () => {
      changeCalls += 1;
      if (changeCalls > 1) throw new Error('sync onChange failure');
    },
  });
  try {
    const now = Date.now();
    manager.schedule(
      'antigravity:sync-throw',
      { retryAt: now + 30, retryAfterMs: 30, detectedAt: now, reason: 'Quota reached', rawDuration: '1s', autoRetry: true },
      'Continue.',
      () => {
        resumeCalls += 1;
        throw new Error('sync onResume failure');
      },
    );
    await delay(100);
    assert.equal(resumeCalls, 1);
    assert.equal(manager.get('antigravity:sync-throw'), undefined);
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', onUncaught);
    manager.close();
  }
});

test('AntigravityOwnedRuntime quota auto-retry uses enqueueAsync under async-only storage admission without crashing', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agentopsdeck-agy-quota-async-')));
  const homeDirectory = join(root, 'private');
  const workspace = join(root, 'workspace');
  mkdirSync(homeDirectory, { mode: 0o700 });
  for (const name of ['config', 'cache', 'data', 'tmp']) mkdirSync(join(homeDirectory, name), { mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });

  const scriptPath = join(root, 'agy-quota-fixture.mjs');
  const counterFile = join(root, 'turn-count.txt');
  writeFileSync(scriptPath, `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv[2] === 'models') {
  process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\n');
  process.exit(0);
}
const sessionId = 'quota-retry-native-session';
const counterFile = ${JSON.stringify(counterFile)};
const write = value => process.stdout.write(JSON.stringify(value) + '\\n');
const update = text => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
createInterface({ input: process.stdin }).on('line', line => {
  const input = JSON.parse(line);
  if (input.method === 'initialize') {
    write({ jsonrpc: '2.0', id: input.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  } else if (input.method === 'session/new') {
    write({ jsonrpc: '2.0', id: input.id, result: { sessionId } });
  } else if (input.method === 'session/resume' || input.method === 'session/set_model') {
    write({ jsonrpc: '2.0', id: input.id, result: {} });
  } else if (input.method === 'session/prompt') {
    const count = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0;
    writeFileSync(counterFile, String(count + 1));
    if (count === 0) {
      update('⚠ Individual quota reached. Resets in 1s.');
    } else {
      update('resumed-after-quota-ok');
    }
    write({ jsonrpc: '2.0', id: input.id, result: { stopReason: 'end_turn' } });
  }
});
`, { mode: 0o755 });
  const wrapper = join(root, 'agy');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  chmodSync(wrapper, 0o755);

  const config = loadConfig({
    AOD_CONNECTOR_TOKENS_FILE: join(root, 'tokens.json'),
    AOD_CONNECTOR_USERS_DATABASE_FILE: join(root, 'connector.sqlite'),
    AOD_SESSION_TITLES_FILE: join(root, 'titles.json'),
    AOD_ANTIGRAVITY_ENABLED: 'true',
    AOD_ANTIGRAVITY_DEDICATED: 'true',
    AOD_ANTIGRAVITY_HOME: homeDirectory,
    AOD_ANTIGRAVITY_WORKSPACE: workspace,
    AOD_ANTIGRAVITY_COMMAND: wrapper,
    AOD_ANTIGRAVITY_STARTUP_TIMEOUT_MS: '5000',
  });
  assert.ok(config.antigravity);

  const users = new ConnectorUserStore(config.connector.usersDatabaseFile, () => true, { runtimeOwner: true });
  let asyncAdmissionCalls = 0;
  // Simulate production Connector async-only storage admission (where sync turns.enqueue throws StorageAdmissionDeferred).
  (users.turns as unknown as { storageAdmission?: unknown; asyncStorageAdmission?: unknown }).storageAdmission = undefined;
  (users.turns as unknown as { asyncStorageAdmission?: (bytes: number, write: () => Promise<void>) => Promise<void> }).asyncStorageAdmission = async (_bytes, write) => {
    asyncAdmissionCalls += 1;
    await delay(5);
    await write();
  };

  const deck = new DeckStore({ sessionTitlesFile: config.sessionTitlesFile });
  const owned = new AntigravityOwnedRuntime({
    store: users,
    config: config.antigravity,
    projection: deck,
    authorize: () => true,
  });

  const uncaught: Error[] = [];
  const onUncaught = (err: Error) => { uncaught.push(err); };
  process.on('uncaughtException', onUncaught);

  try {
    assert.equal(await owned.initialize(), true);
    const created = owned.commands.createSession('Quota Auto Retry', {
      authorize: () => {},
      accept: () => () => {},
    });
    const sessionKey = created.key;

    await users.turns.enqueueAsync('antigravity', {
      id: 'initial-quota-turn',
      sessionKey,
      createdAt: Date.now(),
      payload: { text: 'Start long task', actorId: 'owner', images: [] },
    });
    const beforeRetryAdmissions = asyncAdmissionCalls;
    void owned.driver.wake(sessionKey);

    const deadline = Date.now() + 8_000;
    let resumedTextSeen = false;
    while (Date.now() < deadline) {
      const messages = deck.getMessages(sessionKey);
      if (messages.some(m => m.role === 'assistant' && m.text.includes('resumed-after-quota-ok'))) {
        resumedTextSeen = true;
        break;
      }
      await delay(50);
    }

    assert.equal(resumedTextSeen, true, 'expected quota auto-retry turn to execute and complete');
    assert.ok(asyncAdmissionCalls > beforeRetryAdmissions, 'expected quota auto-retry to reserve async storage admission');
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', onUncaught);
    await owned.close();
    users.close();
    rmSync(root, { recursive: true, force: true });
  }
});
