import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { FederationAuditLog, attachFederationOrigins, sanitizeSenderLabel } from './audit.js';

test('FederationAuditLog records Hub/sender provenance and attaches origins to user messages', () => {
  const db = new DatabaseSync(':memory:');
  const log = new FederationAuditLog(db);
  const now = Date.now();
  log.record({
    id: 'cmd-1',
    ts: now,
    event: 'remote_command',
    bindingId: 'pigclaw-kerosaod',
    hubId: 'hub-85',
    hubLabel: 'PigClaw (.85)',
    actorSubject: 'alice',
    senderLabel: 'Alice\n\u0007',
    grantId: 'grant-1',
    sessionKey: 'codex:s1',
    action: 'send',
    textChars: 11,
    mediaCount: 1,
    textPreview: 'hello world',
    status: 202,
  });
  log.record({
    id: 'cmd-2',
    ts: now + 1000,
    event: 'hub_proxy',
    bindingId: 'pigclaw-kerosaod',
    hubId: 'hub-85',
    actorSubject: 'alice',
    action: 'POST /api/hub/v1/workspace/boards',
    textChars: 42,
    mediaCount: 0,
    status: 200,
  });

  const all = log.recent({ limit: 10 });
  assert.equal(all.length, 2);
  assert.equal(all[1]?.senderLabel, 'Alice');
  assert.equal(all[1]?.hubLabel, 'PigClaw (.85)');
  assert.equal(all[0]?.event, 'hub_proxy');

  const msgs = [
    { id: 'native-msg-1', role: 'user', text: 'hello world', createdAt: now + 500 },
    { id: 'native-msg-2', role: 'assistant', text: 'hello world', createdAt: now + 700 },
    { id: 'native-msg-3', role: 'user', text: 'local prompt', createdAt: now + 800 },
  ];
  const enriched = attachFederationOrigins(msgs, log.originsForSession('codex:s1'));
  assert.deepEqual(enriched[0]?.federationOrigin, {
    bindingId: 'pigclaw-kerosaod',
    hubId: 'hub-85',
    hubLabel: 'PigClaw (.85)',
    subject: 'alice',
    senderLabel: 'Alice',
    receivedAt: now,
  });
  assert.equal(enriched[1]?.federationOrigin, undefined);
  assert.equal(enriched[2]?.federationOrigin, undefined);
  assert.equal(sanitizeSenderLabel('  bob\x00  '), 'bob');
  assert.equal(sanitizeSenderLabel('   '), undefined);
  db.close();
});
