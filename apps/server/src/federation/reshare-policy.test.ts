import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PublishedSessions } from './deck-reader.js';
import { isAllowedHubProxyPath } from './hub-proxy-path.js';
import { Invitations, type Recipient } from './invitations.js';
import { publisherHttp, receiverHttp } from './invitation-http.js';
import { MountStore } from './mount-store.js';
import { ReadAuthority } from './read-authority.js';
import { FederationAuditLog } from './audit.js';
import {
  MAX_FEDERATION_HOPS,
  attenuateDownstreamPolicy,
  canReshareToTarget,
  formatHopAttribution,
  relayTimeoutMs,
  relayUpstreamSessionRequest,
  type ResharePolicy,
} from './reshare-policy.js';

const NODE = 'node_11111111-1111-4111-8111-111111111111';
const NOW = Date.now();

test('attenuateDownstreamPolicy enforces monotonic attenuation and blocks cycles', () => {
  const upstream: ResharePolicy = {
    allowReshare: true,
    maxHops: 1,
    originHubId: 'hub-85',
    originNodeId: NODE,
    originGrantId: 'grant-origin',
    hopChain: ['hub-85'],
    maxScope: 'collaborate',
    upstreamExpires: NOW + 60_000,
  };

  // Normal .85 -> .58 -> aidg attenuation consumes 1 hop and caps expiry.
  const downstream = attenuateDownstreamPolicy(
    upstream,
    'hub-58',
    'hub-aidg',
    { expires: NOW + 120_000, scope: 'collaborate', allowReshare: true, maxHops: 2 },
    NOW,
  );
  assert.deepEqual(downstream.hopChain, ['hub-85', 'hub-58']);
  assert.equal(downstream.maxHops, 0);
  assert.equal(downstream.allowReshare, false);
  assert.equal(downstream.upstreamExpires, upstream.upstreamExpires);

  // Downstream cannot widen read_only to collaborate.
  const roDown = attenuateDownstreamPolicy(
    { ...upstream, maxScope: 'read_only' },
    'hub-58',
    'hub-aidg',
    { expires: NOW + 30_000, scope: 'collaborate' },
    NOW,
  );
  assert.equal(roDown.maxScope, 'read_only');

  // Cycles back to origin or existing hop are rejected.
  assert.equal(canReshareToTarget(upstream, 'hub-85').ok, false);
  assert.equal(canReshareToTarget({ ...upstream, hopChain: ['hub-85', 'hub-58'] }, 'hub-58').ok, false);
  assert.equal(canReshareToTarget({ ...upstream, maxHops: 0 }, 'hub-aidg').ok, false);
  assert.equal(canReshareToTarget({ ...upstream, allowReshare: false }, 'hub-aidg').ok, false);
  assert.equal(MAX_FEDERATION_HOPS, 2);
  assert.equal(relayTimeoutMs(8000), 6500);
  assert.equal(formatHopAttribution('aidg', ['hub-85', 'hub-58']), 'aidg via hub-58');
});

test('relayUpstreamSessionRequest cascades SSE revocation and blocks non-allowlisted actions', async () => {
  const upstream: ResharePolicy = {
    allowReshare: true,
    maxHops: 1,
    originHubId: 'hub-85',
    originNodeId: NODE,
    originGrantId: '00000000-0000-4000-8000-000000000001',
    hopChain: ['hub-85'],
    maxScope: 'read_only',
    upstreamExpires: NOW + 60_000,
  };
  let revoked = false;
  const controller = new AbortController();

  const blocked = await relayUpstreamSessionRequest({
    upstreamPolicy: upstream,
    relayHubId: 'hub-58',
    downstreamHubId: 'hub-aidg',
    upstreamGrantId: upstream.originGrantId,
    action: 'hub-proxy',
    signal: controller.signal,
    dispatchUpstream: async () => new Response('nope'),
    onRevoked: () => { revoked = true; },
  });
  assert.equal(blocked.status, 403);
  assert.equal(revoked, false);

  const enc = new TextEncoder();
  const sseRes = await relayUpstreamSessionRequest({
    upstreamPolicy: upstream,
    relayHubId: 'hub-58',
    downstreamHubId: 'hub-aidg',
    upstreamGrantId: upstream.originGrantId,
    action: 'stream',
    signal: controller.signal,
    dispatchUpstream: async () => new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('event: status\ndata: {"ok":true}\n\n'));
          c.enqueue(enc.encode('event: revoked\ndata: {}\n\n'));
          c.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ),
    onRevoked: () => { revoked = true; },
  });
  const body = await sseRes.text();
  assert.ok(body.includes('event: revoked'));
  assert.equal(revoked, true);

  // hub-proxy-path permanently stays closed to peer & federation endpoints.
  assert.equal(isAllowedHubProxyPath('/api/federation/peer/sessions'), false);
  assert.equal(isAllowedHubProxyPath('/api/hub/v1/federation/mounts'), false);
});

test('stores persist reshare policy, mount provenance, mount publication source, and hopChain audit', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const peer: Recipient = {
      binding: { nodeId: NODE, hubId: 'hub-58', bindingId: 'pair-58' },
      actor: { issuer: 'hub-58', subject: 'relay' },
    };
    const invites = new Invitations(db);
    const id = invites.offer(peer, 'xiaoma-ios', NOW + 60_000, {
      allowReshare: true,
      maxHops: 1,
      originHubId: 'hub-85',
      originNodeId: NODE,
      originGrantId: 'g-origin',
      hopChain: ['hub-85'],
      maxScope: 'collaborate',
      upstreamExpires: NOW + 60_000,
    });
    const policy = invites.resharePolicyFor(id, peer);
    assert.ok(policy);
    assert.equal(policy.allowReshare, true);
    assert.equal(policy.maxHops, 1);
    assert.deepEqual(policy.hopChain, ['hub-85']);

    const mounts = new MountStore(db, 'hub-58');
    const mountId = mounts.attach(peer.actor, peer.binding, id, { nodeId: NODE, kind: 'session', alias: 'xiaoma-ios' });
    mounts.recordProvenance(mountId, policy);
    assert.deepEqual(mounts.provenance(mountId)?.hopChain, ['hub-85']);
    const byMount = mounts.sourcesByMountId(mountId);
    assert.equal(byMount.length, 1);
    assert.equal(byMount[0]?.grantId, id);
    assert.deepEqual(byMount[0]?.actor, peer.actor);

    const published = new PublishedSessions(db);
    published.publishMount(peer.binding, 'xiaoma-relay', mountId);
    assert.deepEqual(published.sourceOf(peer.binding, 'xiaoma-relay'), { kind: 'mount', mountId });

    const audit = new FederationAuditLog(db);
    audit.record({
      event: 'remote_command',
      bindingId: 'pair-58',
      hubId: 'hub-85',
      actorSubject: 'aidg',
      senderLabel: 'aidg',
      action: 'send',
      textChars: 5,
      mediaCount: 0,
      status: 202,
      hopChain: ['hub-85', 'hub-58'],
    });
    assert.deepEqual(audit.recent({ limit: 1 })[0]?.hopChain, ['hub-85', 'hub-58']);
  } finally {
    db.close();
  }
});

test('publisherHttp/receiverHttp transmit and persist reshare provenance on accept', async () => {
  const pubDb = new DatabaseSync(':memory:');
  const recvDb = new DatabaseSync(':memory:');
  try {
    const peer: Recipient = {
      binding: { nodeId: NODE, hubId: 'hub-58', bindingId: 'pair-58' },
      actor: { issuer: 'hub-58', subject: 'relay' },
    };
    const owner = new ReadAuthority(pubDb, NODE);
    owner.bind(peer.binding);
    const invites = new Invitations(pubDb);
    const deadline = Date.now() + 3_600_000;
    const grantId = invites.offer(peer, 'xiaoma-ios', deadline, {
      allowReshare: true,
      maxHops: 1,
      originHubId: 'hub-85',
      originNodeId: NODE,
      hopChain: ['hub-85'],
      maxScope: 'read_only',
      upstreamExpires: deadline,
    });
    const pubApp = publisherHttp(invites, owner, async () => peer, () => deadline);
    const mounts = new MountStore(recvDb, 'hub-58');
    const recvApp = receiverHttp(
      mounts,
      async () => peer,
      async (_peer, path, signal) => pubApp.request(path, { method: 'POST', signal }),
    );
    const acceptRes = await recvApp.request(`/invitations/${grantId}/accept`, { method: 'POST' });
    assert.equal(acceptRes.status, 200);
    const { mountId } = await acceptRes.json() as { mountId: string };
    const prov = mounts.provenance(mountId);
    assert.ok(prov);
    assert.equal(prov.allowReshare, true);
    assert.equal(prov.maxHops, 1);
    assert.equal(prov.originHubId, 'hub-85');
    assert.deepEqual(prov.hopChain, ['hub-85']);
    assert.equal(mounts.sourcesByMountId(mountId)[0]?.grantId, grantId);
  } finally {
    pubDb.close();
    recvDb.close();
  }
});
