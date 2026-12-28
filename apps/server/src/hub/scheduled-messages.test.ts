import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseCreateScheduledMessageInput } from '@agentopsdeck/shared';
import { encodeHubSessionId } from './session-id.js';
import { HubScheduledMessageService, ScheduledMessageError } from './scheduled-messages.js';

const SESSION_KEY = encodeHubSessionId('local', 'antigravity:conv-1');

test('parseCreateScheduledMessageInput validates text, horizon, deliveryMode, and label', () => {
  const now = 1_700_000_000_000;
  assert.equal(parseCreateScheduledMessageInput({ text: '   ', sendAt: now + 60_000 }, now), undefined);
  assert.equal(parseCreateScheduledMessageInput({ text: 'hi', sendAt: now - 60_000 }, now), undefined);
  assert.equal(parseCreateScheduledMessageInput({ text: 'hi', sendAt: now + 31 * 86_400_000 }, now), undefined);
  assert.equal(parseCreateScheduledMessageInput({ text: 'hi', sendAt: now + 60_000, extra: 1 }, now), undefined);
  assert.deepEqual(
    parseCreateScheduledMessageInput({ text: 'Continue after reset', sendAt: now + 3_600_000, deliveryMode: 'web-only', sourceLabel: '5h reset' }, now),
    { text: 'Continue after reset', sendAt: now + 3_600_000, deliveryMode: 'web-only', sourceLabel: '5h reset' },
  );
});

test('HubScheduledMessageService persists, delivers when due, supports cancel/sendNow, and retries transient errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aod-sched-msg-'));
  const snapshotFile = join(dir, 'scheduled.json');
  try {
    let clock = 1_700_000_000_000;
    const delivered: Array<{ id: string; text: string }> = [];
    let failOnce = true;

    const service = new HubScheduledMessageService({
      snapshotFile,
      now: () => clock,
      pollIntervalMs: 0,
      sendDirect: async (record) => {
        if (record.text === 'flaky' && failOnce) {
          failOnce = false;
          return { status: 503, error: 'temporary_unavailable' };
        }
        delivered.push({ id: record.id, text: record.text });
        return { status: 200 };
      },
    });

    const msg1 = service.create('user-a', SESSION_KEY, {
      text: 'Resume task after 5h quota reset',
      sendAt: clock + 60_000,
      sourceLabel: '5h reset',
    });
    const msg2 = service.create('user-a', SESSION_KEY, {
      text: 'Cancel me',
      sendAt: clock + 120_000,
    });
    const msg3 = service.create('user-a', SESSION_KEY, {
      text: 'flaky',
      sendAt: clock + 60_000,
    });
    assert.equal(service.list('user-a', SESSION_KEY).length, 3);
    assert.equal(service.list('user-b', SESSION_KEY).length, 0);

    // Cancel msg2
    const cancelled = service.cancel('user-a', SESSION_KEY, msg2.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.throws(() => service.cancel('user-a', SESSION_KEY, msg2.id), ScheduledMessageError);

    // Reload from disk to verify persistence
    service.close();
    const reloaded = new HubScheduledMessageService({
      snapshotFile,
      now: () => clock,
      pollIntervalMs: 0,
      sendDirect: async (record) => {
        if (record.text === 'flaky' && failOnce) {
          failOnce = false;
          return { status: 503, error: 'temporary_unavailable' };
        }
        delivered.push({ id: record.id, text: record.text });
        return { status: 200 };
      },
    });

    // Not due yet
    assert.equal(await reloaded.tickDue(), 0);
    assert.equal(delivered.length, 0);

    // Advance to due time -> msg1 sends, msg3 fails transiently & reschedules +30s
    clock += 60_000;
    assert.equal(await reloaded.tickDue(), 1);
    assert.deepEqual(delivered.map(d => d.text), ['Resume task after 5h quota reset']);
    const afterFirst = reloaded.list('user-a', SESSION_KEY);
    assert.equal(afterFirst.find(m => m.id === msg1.id)?.status, 'sent');
    assert.equal(afterFirst.find(m => m.id === msg3.id)?.status, 'pending');

    // Send msg3 immediately via sendNow
    const sentNow = await reloaded.sendNow('user-a', SESSION_KEY, msg3.id);
    assert.equal(sentNow.status, 'sent');
    assert.deepEqual(delivered.map(d => d.text), ['Resume task after 5h quota reset', 'flaky']);
    reloaded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
