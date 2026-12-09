import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { historicalMessages } from './app-server.js';
import { describeBatch } from './queued-batch.js';
import { expandCodexHistory } from './history-plan.js';
import { appendTurnContext } from './turn-context.js';
import { inboundMediaReadDirectory } from '../messages/send-message.js';
import { ConnectorUserStore } from '../connector/connector-user-store.js';
import { AsyncCodexHistory } from '../connector/async-codex-history.js';
import { createConnectorCodexHistoryCommands } from '../connector/connector-codex-history-domain.js';
import { PerformanceDiagnostics } from '../diagnostics/performance.js';

const sessionKey = 'codex:batch-images';
const visibleName = 'agentopsdeck-123-abcdefgh-visible.png';
const visible = { type: 'localImage', path: join(inboundMediaReadDirectory(visibleName), visibleName) };
const hidden = { type: 'localImage', path: '/untrusted-private-directory/private.png' };
const embedded = { type: 'image', url: 'data:image/png;base64,PRIVATE-IMAGE' };
const entries = [1, 2].map((imageCount, index) => ({ id: `member-${index}`, sessionKey, state: 'queued' as const,
  createdAt: index + 1, payload: { text: `input ${index}`, images: Array(imageCount).fill('image') } }));

async function history(content: unknown[]) {
  return historicalMessages(sessionKey, [{ id: 'run', status: 'completed', startedAt: 1,
    items: [{ id: 'input', type: 'userMessage', content }] }]);
}

for (const images of [[hidden, visible, embedded], [embedded, hidden, visible], [embedded, hidden, embedded]]) {
  test(`batch history retains native attachment slots before visibility filtering (${images.indexOf(visible)})`, async () => {
    const batch = describeBatch(entries)!;
    const messages = await history([{ type: 'text', text: entries.map(entry => entry.payload.text).join(batch.separator) }, ...images]);
    const expanded = expandCodexHistory(messages, () => batch);
    assert.deepEqual(expanded.map(message => [message.id, message.text]), entries.map(entry => [entry.id, entry.payload.text]));
    assert.equal(expanded[0]!.media, undefined);
    assert.deepEqual(expanded[1]!.media?.map(media => media.url) ?? [],
      images.includes(visible) ? [`/api/media/inbound/${visibleName}`] : []);
    assert.doesNotMatch(JSON.stringify(expanded), /PRIVATE-IMAGE|untrusted-private-directory|data:image/);
  });
}

test('image-only native input remains available for batch identity validation without exposing image payloads', async () => {
  const messages = await history([embedded]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.role, 'user');
  assert.equal(messages[0]!.text, '');
  assert.deepEqual(messages[0]!.media, []);
  assert.doesNotMatch(JSON.stringify(messages), /PRIVATE-IMAGE|data:image/);
});

for (const mismatch of ['missing', 'extra'] as const) test(`native ${mismatch} attachments still fail closed`, async () => {
  const batch = describeBatch(entries)!;
  const messages = await history([{ type: 'text', text: entries.map(entry => entry.payload.text).join(batch.separator) },
    ...Array(mismatch === 'missing' ? 2 : 4).fill(embedded)]);
  assert.throws(() => expandCodexHistory(messages, () => batch), /attachment boundaries/);
});

test('async history normalization preserves native image slots and never changes protected execution or queue', async () => {
  const store = new ConnectorUserStore(':memory:');
  const commands = createConnectorCodexHistoryCommands(store);
  const reader = new AsyncCodexHistory({ command: async (kind: any, input: any) => commands(kind, input) } as any,
    new PerformanceDiagnostics(() => {}));
  try {
    const batch = describeBatch(entries)!;
    const envelope = entries.map(entry => entry.payload.text).join(batch.separator);
    const appended = appendTurnContext([{ type: 'text', text: envelope }], 'private board context');
    store.codexExecutions.begin(sessionKey, 'member-0', 'connection', false, batch, false, appended.proof);
    store.codexExecutions.acknowledge(sessionKey, 'member-0', 'connection', 'run', () => {});
    await store.turns.enqueueAsync('codex', { id: 'unknown', sessionKey, state: 'outcome_unknown', createdAt: 5,
      payload: { text: 'do not resend', images: [] } });
    const before = store.codexExecutions.get(sessionKey);
    const queueBefore = store.turns.list('codex', sessionKey);
    const messages = await history([...appended.input, hidden, visible, embedded]);
    const plan = await reader.prepare(sessionKey, messages);
    assert.deepEqual(plan.messages.map(message => message.text), entries.map(entry => entry.payload.text));
    assert.equal(plan.messages[0]!.media, undefined);
    assert.equal(plan.messages[1]!.media?.[0]?.url, `/api/media/inbound/${visibleName}`);
    assert.deepEqual(store.codexExecutions.get(sessionKey), before);
    assert.deepEqual(store.turns.list('codex', sessionKey), queueBefore);
    assert.equal(store.codexExecutions.canStart(sessionKey), false);
    assert.equal(plan.queue[0]?.entry.state, 'outcome_unknown');
    assert.doesNotMatch(JSON.stringify(plan), /PRIVATE-IMAGE|untrusted-private-directory|private board context|data:image/);
  } finally { await reader.close(); commands.dispose(); store.close(); }
});
