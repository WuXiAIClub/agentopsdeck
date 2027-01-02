import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { normalizeFederationCreationPolicy } from '@agentopsdeck/shared';
import { FederationAuditLog } from './audit.js';
import { CreationOffers, type CreationProfile } from './creation.js';
import { bindingKey, principalKey } from './foundation.js';
import { Invitations, type Recipient } from './invitations.js';
import { DynamicPairingStore } from './pairing.js';
import { createPublicationHandler } from './peer-service.js';
import { ReadAuthority } from './read-authority.js';

const NODE_ID = 'node_11111111-1111-4111-8111-111111111111';
const PEER: Recipient = {
  binding: { nodeId: NODE_ID, hubId: 'hub-peer', bindingId: 'pair-peer' },
  actor: { issuer: 'hub-peer', subject: 'alice' },
};

test('normalizeFederationCreationPolicy clamps quotas and filters unknown runtimes', () => {
  const policy = normalizeFederationCreationPolicy({
    enabled: true,
    allowedRuntimes: ['codex', 'bogus-runtime', 'antigravity', 'codex'],
    allowedProfiles: ['native-codex', 'bad/profile!'],
    maxSessionsPerDay: 999,
    maxActiveSessions: 0,
    autoParticipate: true,
    defaultShareHours: 24,
  });
  assert.ok(policy);
  assert.deepEqual(policy.allowedRuntimes, ['codex', 'antigravity']);
  assert.deepEqual(policy.allowedProfiles, ['native-codex']);
  assert.equal(policy.maxSessionsPerDay, 100);
  assert.equal(policy.maxActiveSessions, 1);
  assert.equal(policy.defaultShareHours, 24);
  assert.equal(normalizeFederationCreationPolicy({ enabled: 'yes' }), undefined);
});

test('CreationOffers.redeemDirect enforces idempotency and atomic daily/active quotas', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    let createdCount = 0;
    const profile: CreationProfile = {
      id: 'native-codex',
      generation: 'gen-1',
      read: async () => [],
      create: async ({ commandId }) => {
        createdCount += 1;
        return { commandId, alias: `codex-direct-${createdCount}` };
      },
    };
    const offers = new CreationOffers(db, NODE_ID, [profile], () => true);

    const req1 = randomUUID();
    const r1 = await offers.redeemDirect(PEER, 'native-codex', req1, {
      maxSessionsPerDay: 2,
      maxActiveSessions: 2,
      defaultShareHours: 24,
    });
    assert.ok(r1 && r1.state === 'created');
    assert.equal(createdCount, 1);

    // Idempotent retry reuses the first creation without consuming quota or calling create().
    const r1Retry = await offers.redeemDirect(PEER, 'native-codex', req1, {
      maxSessionsPerDay: 2,
      maxActiveSessions: 2,
      defaultShareHours: 24,
    });
    assert.ok(r1Retry && r1Retry.state === 'created' && r1Retry.reused === true);
    assert.equal(r1Retry.id, r1.id);
    assert.equal(createdCount, 1);

    const r2 = await offers.redeemDirect(PEER, 'native-codex', randomUUID(), {
      maxSessionsPerDay: 2,
      maxActiveSessions: 2,
      defaultShareHours: 24,
    });
    assert.ok(r2 && r2.state === 'created');
    assert.equal(createdCount, 2);

    // Third distinct request exceeds daily quota.
    const r3 = await offers.redeemDirect(PEER, 'native-codex', randomUUID(), {
      maxSessionsPerDay: 2,
      maxActiveSessions: 5,
      defaultShareHours: 24,
    });
    assert.deepEqual(r3, { state: 'quota_exceeded' });
    assert.equal(createdCount, 2);

    const usage = offers.quotaUsage(PEER);
    assert.deepEqual(usage, { todayCount: 2, activeCount: 2 });

    // Inactive/revoked peer fails closed before touching quota or invoking profile.create.
    const offlineOffers = new CreationOffers(db, NODE_ID, [profile], () => false);
    const offlineResult = await offlineOffers.redeemDirect(PEER, 'native-codex', randomUUID(), {
      maxSessionsPerDay: 10,
      maxActiveSessions: 10,
      defaultShareHours: 24,
    });
    assert.equal(offlineResult, undefined);
    assert.equal(createdCount, 2);
  } finally {
    db.close();
  }
});

test('DynamicPairingStore persists creation_policy_json defaulting to disabled', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = new DynamicPairingStore(db);
    // Generate a valid self-signed test cert via node:crypto? Use a minimal PEM fixture by inserting directly.
    db.prepare(`INSERT INTO federation_dynamic_recipients
      (binding_id, hub_id, subject, certificate_pem, fingerprint, label, allow_full_proxy, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)`).run('pair-a', 'hub-a', 'alice', 'CERT', 'FP-1', 'Hub A', 1000);
    assert.equal(store.listRecipients()[0]!.creationPolicy, undefined);

    const policy = normalizeFederationCreationPolicy({
      enabled: true,
      allowedRuntimes: ['codex'],
      maxSessionsPerDay: 3,
      maxActiveSessions: 2,
      autoParticipate: true,
      defaultShareHours: 0,
    })!;
    assert.equal(store.setRecipientCreationPolicy('pair-a', policy), true);
    assert.deepEqual(store.listRecipients()[0]!.creationPolicy, policy);

    assert.equal(store.setRecipientCreationPolicy('pair-a', null), true);
    assert.equal(store.listRecipients()[0]!.creationPolicy, undefined);
  } finally {
    db.close();
  }
});

test('peer-service directCreation routes fail closed when disabled and record session_create audit', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const owner = new ReadAuthority(db, NODE_ID);
    owner.bind(PEER.binding);
    const invites = new Invitations(db);
    const audit = new FederationAuditLog(db);
    const disabledHandler = createPublicationHandler(
      [],
      owner,
      invites,
      () => undefined,
      async () => [],
    );
    const capRes = await disabledHandler.handle(PEER, new Request('https://peer.local/creation/capabilities'));
    assert.equal(capRes.status, 200);
    assert.deepEqual(await capRes.json(), { enabled: false });

    const denyRes = await disabledHandler.handle(
      PEER,
      new Request('https://peer.local/creation/direct', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileId: 'native-codex', requestId: randomUUID() }),
      }),
    );
    assert.equal(denyRes.status, 403);

    const enabledHandler = createPublicationHandler(
      [],
      owner,
      invites,
      () => undefined,
      async () => [],
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
      {
        directCreation: {
          capabilities: () => ({
            enabled: true,
            runtimes: ['codex'],
            profiles: [{ id: 'native-codex', runtime: 'codex' }],
            remainingToday: 5,
            maxSessionsPerDay: 5,
            activeCount: 0,
            maxActiveSessions: 3,
            autoParticipate: true,
          }),
          create: async (peer, input) => {
            if ('cwd' in input) return Response.json({ error: 'Raw cwd forbidden' }, { status: 400 });
            audit.record({
              event: 'session_create',
              bindingId: peer.binding.bindingId,
              hubId: peer.actor.issuer,
              actorSubject: peer.actor.subject,
              action: `direct:${String(input.profileId)}`,
              textChars: 0,
              mediaCount: 0,
              status: 201,
            });
            return Response.json({ state: 'created', grant: randomUUID(), alias: 'created-test' });
          },
        },
      },
    );
    const badCwd = await enabledHandler.handle(
      PEER,
      new Request('https://peer.local/creation/direct', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileId: 'native-codex', requestId: randomUUID(), cwd: '/etc' }),
      }),
    );
    assert.equal(badCwd.status, 400);

    const ok = await enabledHandler.handle(
      PEER,
      new Request('https://peer.local/creation/direct', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileId: 'native-codex', requestId: randomUUID() }),
      }),
    );
    assert.equal(ok.status, 200);
    assert.ok(audit.recent({ limit: 5 }).some(e => e.event === 'session_create'));
    void bindingKey;
    void principalKey;
  } finally {
    db.close();
  }
});
