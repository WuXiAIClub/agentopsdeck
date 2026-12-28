import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DeckStore } from '../projection/deck-store.js';
import { PublishedSessions, deckReader } from './deck-reader.js';
import { ReadAuthority } from './read-authority.js';
import { readHttp } from './read-http.js';
import { isBlockedControlCommand, nativeCreationProfile, nativeSessionWorker } from './native-bridge.js';
import { DynamicPairingStore } from './pairing.js';
import { startFederation } from './runtime.js';
import { memberHttp } from './member-http.js';
import { AsyncHubMemberRequests } from '../hub/async-member-request.js';
import type { AsyncHubMemberOwner } from '../hub/async-member-owner.js';

function cert(dir: string, name: string) {
  const key = join(dir, name + '.key');
  const pem = join(dir, name + '.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', key, '-out', pem, '-days', '2', '-nodes', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  return { key, cert: pem };
}

async function freePort(): Promise<number> {
  const s = netServer();
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address() as { port: number };
  await new Promise<void>(resolve => s.close(() => resolve()));
  return port;
}

test('deckReader supports non-Codex runtimes, dynamic publishing, and on-demand hydration', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const deck = new DeckStore();
  const nodeId = 'node_00000000-0000-4000-8000-000000000010';
  const binding = { nodeId, hubId: 'hub-b', bindingId: 'pair-1' };
  const owner = new ReadAuthority(db, nodeId, () => 1);
  owner.bind(binding);
  const aliases = new PublishedSessions(db);

  // Dynamically publish Claude, Hermes, and Antigravity sessions
  const claudeKey = 'claude-code:sess-1';
  const alias = aliases.publishDynamic(binding, claudeKey);
  assert.equal(aliases.publishDynamic(binding, claudeKey), alias);
  assert.equal(aliases.resolve(binding, alias), claudeKey);
  assert.equal(aliases.aliasFor(binding, claudeKey), alias);

  const target = { binding, actor: { issuer: 'hub-b', subject: 'alice' }, grantId: 'grant-1',
    resource: { nodeId, alias, kind: 'session' as const } };
  assert.ok(owner.apply(target, 0, 100, 200));

  deck.upsertSession({ sessionKey: claudeKey, agentId: 'claude-code', source: 'claude-code', title: 'Backend Debug', status: 'idle' });
  let ready = false;
  let hydratedCount = 0;
  const reader = deckReader(deck, aliases, () => ready, async key => {
    hydratedCount++;
    assert.equal(key, claudeKey);
    deck.addMessage({ id: 'u1', sessionKey: claudeKey, role: 'user', text: 'check bug', createdAt: 1 });
    // Non-Codex settled assistant reply has phase === undefined
    deck.addMessage({ id: 'a1', sessionKey: claudeKey, role: 'assistant', text: 'fixed it', createdAt: 2 });
    // Commentary/thinking and tools remain filtered out
    deck.addMessage({ id: 'c1', sessionKey: claudeKey, role: 'assistant', phase: 'commentary', text: 'thinking', createdAt: 3 });
    deck.addMessage({ id: 't1', sessionKey: claudeKey, role: 'tool', text: 'secret tool output', createdAt: 4 });
    ready = true;
  });

  const app = readHttp(owner, async () => target, reader);
  const res = await app.request('/sessions/grant-1/messages');
  assert.equal(res.status, 200);
  assert.equal(hydratedCount, 1);
  const body = await res.json() as { messages: Array<{ sequence: number; role: string; text: string }> };
  assert.deepEqual(body.messages, [
    { sequence: 1, role: 'user', text: 'check bug' },
    { sequence: 2, role: 'assistant', text: 'fixed it' },
  ]);
});

test('nativeSessionWorker blocks control slash commands and forwards regular prompts', async () => {
  assert.equal(isBlockedControlCommand('/stop'), true);
  assert.equal(isBlockedControlCommand('  /compact now'), true);
  assert.equal(isBlockedControlCommand('/approve'), true);
  assert.equal(isBlockedControlCommand('Please fix the failing test'), false);

  const sent: Array<{ sessionKey: string; commandId: string; text: string }> = [];
  const worker = nativeSessionWorker('hermes:main', {
    async sendMessage(sessionKey, input) {
      sent.push({ sessionKey, ...input });
      return input.commandId;
    },
  });
  await assert.rejects(() => worker.accept({ commandId: 'c1', messageId: 'm1', actorId: 'a', text: '/stop' }), /not permitted/);
  const ack = await worker.accept({ commandId: 'c2', messageId: 'm2', actorId: 'a', text: 'hello agent' });
  assert.equal(ack, 'c2');
  assert.deepEqual(sent, [{ sessionKey: 'hermes:main', commandId: 'c2', text: 'hello agent' }]);
});

test('DynamicPairingStore persists and validates recipients and imports', t => {
  const root = mkdtempSync(join(tmpdir(), 'aod-dyn-pair-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const peerCert = cert(root, 'peer');
  const pem = readFileSync(peerCert.cert, 'utf8');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new DynamicPairingStore(db);

  const r = store.addRecipient({ bindingId: 'alice-pair', hubId: 'hub-b', subject: 'alice', certificatePem: pem, label: 'Alice' });
  assert.equal(r.bindingId, 'alice-pair');
  assert.equal(store.listRecipients().length, 1);
  const validNodeId = 'node_00000000-0000-4000-8000-000000000001';
  assert.throws(() => store.addImport({
    bindingId: 'bad-node', nodeId: 'node-1', subject: 'alice', origin: 'https://127.0.0.1:9443', certificatePem: pem,
  }), /Invalid federation node/);
  assert.throws(() => store.addImport({
    bindingId: 'bad', nodeId: validNodeId, subject: 'alice', origin: 'http://127.0.0.1:9443', certificatePem: pem,
  }), /HTTPS/);
  assert.throws(() => store.addImport({
    bindingId: 'ssrf-meta', nodeId: validNodeId, subject: 'alice', origin: 'https://169.254.169.254', transport: 'https-signed',
  }), /not allowed/);
  assert.throws(() => store.addImport({
    bindingId: 'ssrf-loop', nodeId: validNodeId, subject: 'alice', origin: 'https://127.0.0.1:8443', transport: 'https-signed',
  }), /not allowed/);
  const imp = store.addImport({
    bindingId: 'from-a', nodeId: validNodeId, subject: 'alice', origin: 'https://127.0.0.1:9443', certificatePem: pem, label: 'Keros Mac',
  });
  assert.equal(r.allowFullProxy, false);
  assert.equal(store.setRecipientFullProxy('alice-pair', true), true);
  assert.equal(store.listRecipients()[0]?.allowFullProxy, true);
  assert.equal(imp.bindingId, 'from-a');
  assert.equal(store.listImports().length, 1);
  assert.equal(store.removeRecipient('alice-pair'), true);
  assert.equal(store.removeImport('from-a'), true);
});

test('end-to-end dynamic pairing, preview, dynamic share, inbox pull, native collaboration, and native creation over mTLS', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aod-fed-e2e-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pubCert = cert(root, 'pub');
  const recCert = cert(root, 'rec');
  const port = await freePort();
  const nodeId = 'node_00000000-0000-4000-8000-000000000099';
  const hubA = 'hub-a';
  const hubB = 'hub-b';

  const deck = new DeckStore();
  const sessionKey = 'hermes:dev-sync';
  deck.upsertSession({ sessionKey, agentId: 'hermes', source: 'hermes', title: 'Dev Sync Chat', status: 'idle', lastActiveAt: 100 });
  deck.addMessage({ id: 'u1', sessionKey, role: 'user', text: 'Initial prompt', createdAt: 10 });
  deck.addMessage({ id: 'a1', sessionKey, role: 'assistant', text: 'Initial answer', createdAt: 11 });

  const delivered: Array<{ sessionKey: string; text: string }> = [];
  let createdCount = 0;

  const pubFile = join(root, 'pub.json');
  const recFile = join(root, 'rec.json');
  // Start BOTH hubs with ZERO static recipients and ZERO static imports — pure dynamic pairing!
  writeFileSync(pubFile, JSON.stringify({
    publication: {
      host: '127.0.0.1',
      port,
      publicOrigin: `https://127.0.0.1:${port}`,
      ...pubCert,
      ca: recCert.cert,
      allowNativeCollaboration: true,
      allowNativeCreation: true,
      defaultBudget: { payer: 'host-team', turnsPerDay: 5 },
      recipients: [],
    },
  }));
  writeFileSync(recFile, JSON.stringify({
    clientIdentity: { ...recCert, ca: pubCert.cert },
    imports: [],
  }));

  const pubService = await startFederation(
    { file: pubFile, database: join(root, 'pub.sqlite'), exportEnabled: true, importEnabled: false },
    hubA,
    {
      nodeId,
      connectionId: 'local',
      deck,
      ready: () => true,
      nativeBridge: {
        async sendMessage(key, input) {
          delivered.push({ sessionKey: key, text: input.text });
          deck.addMessage({ id: 'u-' + input.commandId, sessionKey: key, role: 'user', text: input.text, createdAt: Date.now() });
          deck.addMessage({ id: 'a-' + input.commandId, sessionKey: key, role: 'assistant', text: 'Echo: ' + input.text, createdAt: Date.now() + 1 });
          return input.commandId;
        },
        async createSession({ runtime, title }) {
          createdCount++;
          const key = `${runtime}:created-${createdCount}`;
          deck.upsertSession({ sessionKey: key, agentId: runtime, source: runtime, title: title ?? 'Created', status: 'idle', lastActiveAt: Date.now() });
          deck.addMessage({ id: 'init-' + createdCount, sessionKey: key, role: 'assistant', text: 'Ready in ' + runtime, createdAt: Date.now() });
          return { sessionKey: key };
        },
        availableRuntimes: () => ['codex', 'hermes'],
      },
    },
  );
  t.after(() => pubService.close());

  const recService = await startFederation(
    { file: recFile, database: join(root, 'rec.sqlite'), exportEnabled: false, importEnabled: true },
    hubB,
  );
  t.after(() => recService.close());

  const reqAuthA = new AsyncHubMemberRequests({
    command: async () => ({ principal: { userId: 'owner-a', admin: true }, recoveryScope: 'a'.repeat(64) }),
  } as Pick<AsyncHubMemberOwner, 'command'>);
  const reqAuthB = new AsyncHubMemberRequests({
    command: async () => ({ principal: { userId: 'alice', admin: true }, recoveryScope: 'b'.repeat(64) }),
  } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(() => Promise.all([reqAuthA.close(), reqAuthB.close()]));
  const appA = memberHttp(hubA, reqAuthA, pubService.mounts, pubService.dispatch,
    pubService.peers, pubService.management, nodeId, pubService.importManagement);
  const appB = memberHttp(hubB, reqAuthB, recService.mounts, recService.dispatch,
    recService.peers, recService.management, undefined, recService.importManagement);

  const reqA = (path: string, method = 'GET', body?: unknown) => appA.request(path, {
    method,
    headers: { 'x-agentopsdeck-key': 'k-a', 'x-agentopsdeck-recovery-scope': 'a'.repeat(64), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const reqB = (path: string, method = 'GET', body?: unknown) => appB.request(path, {
    method,
    headers: { 'x-agentopsdeck-key': 'k-b', 'x-agentopsdeck-recovery-scope': 'b'.repeat(64), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  // 1. Exchange pairing bundles dynamically without restart
  const bundleA = await (await reqA('/pairing/bundle')).json() as {
    publisher: { nodeId: string; origin: string; certificatePem: string };
  };
  const bundleB = await (await reqB('/pairing/bundle')).json() as {
    hubId: string; subject: string; clientCertificatePem: string;
  };
  assert.equal(bundleA.publisher.nodeId, nodeId);
  assert.equal(bundleB.subject, 'alice');

  const addRecRes = await reqA('/sharing/pairing/recipients', 'POST', {
    bindingId: 'alice-mac', hubId: bundleB.hubId, subject: bundleB.subject,
    certificatePem: bundleB.clientCertificatePem, label: 'Alice',
  });
  assert.equal(addRecRes.status, 201);

  const addImpRes = await reqB('/pairing/imports', 'POST', {
    bindingId: 'alice-mac', nodeId: bundleA.publisher.nodeId, origin: bundleA.publisher.origin,
    certificatePem: bundleA.publisher.certificatePem, label: 'Keros Mac',
  });
  assert.equal(addImpRes.status, 201);

  // 2. Owner lists local sessions & previews share
  const localSessions = await (await reqA('/sharing/sessions')).json() as { sessions: Array<{ sessionKey: string; title: string }> };
  assert.equal(localSessions.sessions[0]?.sessionKey, sessionKey);

  const previewRes = await reqA('/sharing/preview', 'POST', {
    binding: 'alice-mac', sessionKeys: [sessionKey, 'missing:1'], hours: 24, allowParticipation: true,
  });
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json() as { items: Array<{ shareable: boolean; scope?: string }> };
  assert.equal(preview.items[0]?.shareable, true);
  assert.equal(preview.items[0]?.scope, 'collaborate');
  assert.equal(preview.items[1]?.shareable, false);

  // 3. Owner dynamically shares session with auto-collaboration enabled
  const offerRes = await reqA('/sharing/alice-mac/offer-session', 'POST', {
    sessionKey, hours: 24, allowParticipation: true,
  });
  assert.equal(offerRes.status, 201);
  const { id: inviteId } = await offerRes.json() as { id: string; alias: string };

  // Also issue a native creation offer (native-hermes)
  const createOfferRes = await reqA('/sharing/creation/offers', 'POST', {
    bindings: ['alice-mac'], profile: 'native-hermes', hours: 1,
  });
  assert.equal(createOfferRes.status, 200);
  const { offers: [creationOfferId] } = await createOfferRes.json() as { offers: string[] };

  // 4. Receiver pulls inbox automatically (no manual UUID copy-paste!)
  const inbox = await (await reqB('/inbox')).json() as {
    invitations: Array<{ id: string; binding: string; title?: string; runtime?: string }>;
    creationOffers: Array<{ id: string; profile: string }>;
  };
  assert.equal(inbox.invitations.length, 1);
  assert.equal(inbox.invitations[0]?.id, inviteId);
  assert.equal(inbox.invitations[0]?.title, 'Dev Sync Chat');
  assert.equal(inbox.invitations[0]?.runtime, 'hermes');
  assert.equal(inbox.creationOffers.length, 1);
  assert.equal(inbox.creationOffers[0]?.id, creationOfferId);

  // 5. Receiver accepts invitation -> collaboration is auto-enabled -> sends real message!
  const acceptRes = await reqB(`/publishers/alice-mac/invitations/${inviteId}/accept`, 'POST');
  assert.equal(acceptRes.status, 200);
  const { mountId } = await acceptRes.json() as { mountId: string };

  const metaRes = await reqB(`/mounts/${mountId}/meta`);
  assert.equal(metaRes.status, 200);
  const meta = await metaRes.json() as { title?: string; runtime?: string; collaborationEnabled: boolean };
  assert.equal(meta.title, 'Dev Sync Chat');
  assert.equal(meta.runtime, 'hermes');
  assert.equal(meta.collaborationEnabled, true);

  const part = await (await reqB(`/mounts/${mountId}/participation`)).json() as {
    source: string; grant: string; version: number; budget?: { payer: string; remaining: number };
  };
  assert.equal(part.version, 1);
  assert.equal(part.budget?.payer, 'host-team');
  assert.equal(part.budget?.remaining, 5);

  const submitRes = await reqB(`/mounts/${mountId}/submit`, 'POST', {
    source: part.source, grant: part.grant, version: part.version,
    requestId: '00000000-0000-4000-8000-000000000123', text: 'Hi from Alice!',
  });
  assert.equal(submitRes.status, 202);

  // Wait for async queue dispatch to nativeBridge
  for (let i = 0; i < 40 && delivered.length === 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.deepEqual(delivered, [{ sessionKey, text: 'Hi from Alice!' }]);

  const msgRes = await (await reqB(`/mounts/${mountId}/messages`)).json() as {
    messages: Array<{ role: string; text: string }>;
  };
  assert.ok(msgRes.messages.some(m => m.text === 'Echo: Hi from Alice!'));

  // 6. Receiver redeems native creation offer -> real Hermes session created and readable!
  const redeemRes = await reqB(`/publishers/alice-mac/creation/${creationOfferId}/${creationOfferId}`, 'POST');
  assert.equal(redeemRes.status, 200);
  const redeemBody = await redeemRes.json() as { state: string; mountId: string };
  assert.equal(redeemBody.state, 'created');
  const createdMsgs = await (await reqB(`/mounts/${redeemBody.mountId}/messages`)).json() as {
    messages: Array<{ role: string; text: string }>;
  };
  assert.deepEqual(createdMsgs.messages, [{ sequence: 1, role: 'assistant', text: 'Ready in hermes' }]);
});

test('nativeCreationProfile rejects unsupported runtimes', () => {
  const deck = new DeckStore();
  assert.throws(() => nativeCreationProfile(
    { id: 'bad', runtime: 'shell' as 'codex' },
    { createSession: async () => ({ sessionKey: 'codex:1' }) },
    deck,
    () => true,
  ), /Unsupported/);
});

test('hot-paired self-signed Hubs complete mTLS without pre-shared CA, enrich /mounts, list imports, and reject retired binding reuse', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aod-hot-selfsigned-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pubCert = cert(root, 'hub-a');
  const recCert = cert(root, 'hub-b');
  const port = await freePort();
  const nodeId = 'node_00000000-0000-4000-8000-000000000088';

  const deck = new DeckStore();
  const sessionKey = 'codex:live-chat';
  deck.upsertSession({ sessionKey, agentId: 'codex', source: 'codex', title: 'Multi-Hub Architecture', status: 'idle', lastActiveAt: 500 });
  deck.addMessage({ id: 'u1', sessionKey, role: 'user', text: 'Plan federation', createdAt: 10 });
  deck.addMessage({ id: 'a1', sessionKey, role: 'assistant', phase: 'final_answer', text: 'Ready to pair', createdAt: 11 });

  const pubFile = join(root, 'hub-a.json');
  const recFile = join(root, 'hub-b.json');
  // Neither Hub trusts the other's cert at startup: each only has its OWN self-signed cert as CA!
  writeFileSync(pubFile, JSON.stringify({
    publication: {
      host: '127.0.0.1',
      port,
      publicOrigin: `https://127.0.0.1:${port}`,
      ...pubCert,
      ca: pubCert.cert,
      allowNativeCollaboration: true,
      recipients: [],
    },
  }));
  writeFileSync(recFile, JSON.stringify({
    clientIdentity: { ...recCert, ca: recCert.cert },
    imports: [],
  }));

  const pubService = await startFederation(
    { file: pubFile, database: join(root, 'a.sqlite'), exportEnabled: true, importEnabled: false },
    'hub-a',
    {
      nodeId,
      connectionId: 'local',
      deck,
      ready: () => true,
      nativeBridge: { async sendMessage(_key, input) { return input.commandId; } },
    },
  );
  t.after(() => pubService.close());

  const recService = await startFederation(
    { file: recFile, database: join(root, 'b.sqlite'), exportEnabled: false, importEnabled: true },
    'hub-b',
  );
  t.after(() => recService.close());

  const reqAuthA = new AsyncHubMemberRequests({
    command: async () => ({ principal: { userId: 'owner', admin: true }, recoveryScope: 'a'.repeat(64) }),
  } as Pick<AsyncHubMemberOwner, 'command'>);
  const reqAuthB = new AsyncHubMemberRequests({
    command: async () => ({ principal: { userId: 'bob', admin: true }, recoveryScope: 'b'.repeat(64) }),
  } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(() => Promise.all([reqAuthA.close(), reqAuthB.close()]));

  const appA = memberHttp('hub-a', reqAuthA, pubService.mounts, pubService.dispatch,
    pubService.peers, pubService.management, nodeId, pubService.importManagement);
  const appB = memberHttp('hub-b', reqAuthB, recService.mounts, recService.dispatch,
    recService.peers, recService.management, undefined, recService.importManagement);

  const reqA = (path: string, method = 'GET', body?: unknown) => appA.request(path, {
    method,
    headers: { 'x-agentopsdeck-recovery-scope': 'a'.repeat(64), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const reqB = (path: string, method = 'GET', body?: unknown) => appB.request(path, {
    method,
    headers: { 'x-agentopsdeck-recovery-scope': 'b'.repeat(64), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const bundleA = await (await reqA('/pairing/bundle')).json() as {
    publisher: { nodeId: string; origin: string; certificatePem: string };
  };
  const bundleB = await (await reqB('/pairing/bundle')).json() as {
    hubId: string; subject: string; clientCertificatePem: string;
  };

  assert.equal((await reqA('/sharing/pairing/recipients', 'POST', {
    bindingId: 'bob-58', hubId: bundleB.hubId, subject: bundleB.subject,
    certificatePem: bundleB.clientCertificatePem, label: 'Bob .58',
  })).status, 201);
  assert.equal((await reqB('/pairing/imports', 'POST', {
    bindingId: 'bob-58', nodeId: bundleA.publisher.nodeId, origin: bundleA.publisher.origin,
    certificatePem: bundleA.publisher.certificatePem, label: 'Hub .85',
  })).status, 201);

  // /sharing exposes configured import peers for Hub B
  const sharingB = await (await reqB('/sharing')).json() as {
    imports: Array<{ binding: string; nodeId: string; origin?: string; label?: string; dynamic?: boolean }>;
  };
  assert.equal(sharingB.imports.length, 1);
  assert.equal(sharingB.imports[0]?.binding, 'bob-58');
  assert.equal(sharingB.imports[0]?.label, 'Hub .85');
  assert.equal(sharingB.imports[0]?.dynamic, true);

  // Offer & accept over freshly established self-signed mTLS without restart!
  const { id: inviteId } = await (await reqA('/sharing/bob-58/offer-session', 'POST', {
    sessionKey, hours: 24, allowParticipation: true,
  })).json() as { id: string };
  const inbox = await (await reqB('/inbox')).json() as { invitations: Array<{ id: string }>; offlineBindings: string[] };
  assert.deepEqual(inbox.offlineBindings, []);
  assert.equal(inbox.invitations[0]?.id, inviteId);

  const accept = await reqB(`/publishers/bob-58/invitations/${inviteId}/accept`, 'POST');
  assert.equal(accept.status, 200);
  const { mountId } = await accept.json() as { mountId: string };

  // /mounts directory returns enriched metadata directly
  const dir = await (await reqB('/mounts')).json() as {
    sessions: Array<{ mountId: string; title?: string; runtime?: string; publisherLabel?: string; collaborationEnabled?: boolean }>;
  };
  assert.equal(dir.sessions.length, 1);
  assert.equal(dir.sessions[0]?.mountId, mountId);
  assert.equal(dir.sessions[0]?.title, 'Multi-Hub Architecture');
  assert.equal(dir.sessions[0]?.runtime, 'codex');
  assert.equal(dir.sessions[0]?.publisherLabel, 'Hub .85');
  assert.equal(dir.sessions[0]?.collaborationEnabled, true);

  // Removing recipient immediately revokes TLS trust and prevents reusing retired bindingId
  assert.equal((await reqA('/sharing/pairing/recipients/bob-58', 'DELETE')).status, 200);
  const inboxAfter = await (await reqB('/inbox')).json() as { offlineBindings: string[] };
  assert.deepEqual(inboxAfter.offlineBindings, ['bob-58']);
  const reuseRes = await reqA('/sharing/pairing/recipients', 'POST', {
    bindingId: 'bob-58', hubId: bundleB.hubId, subject: bundleB.subject,
    certificatePem: bundleB.clientCertificatePem,
  });
  assert.equal(reuseRes.status, 400);

  // Removing import peer cleans up Hub B's /sharing imports list
  assert.equal((await reqB('/pairing/imports/bob-58', 'DELETE')).status, 200);
  const sharingAfter = await (await reqB('/sharing')).json() as { imports: unknown[] };
  assert.deepEqual(sharingAfter.imports, []);
});

test('createSurfaceNativeBridge parses Connector { key } creation responses and pre-start configured runtimes', async () => {
  const { createSurfaceNativeBridge } = await import('./native-bridge.js');
  const seen: Array<{ url: string; idempotencyKey: string | null; body: unknown }> = [];
  const bridge = createSurfaceNativeBridge({
    ready: true,
    credentials: { token: () => 'daily-tok' },
    deck: new DeckStore(),
    runtimes: {
      codex: { enabled: true },
      hermes: { ready: false, agents: [{ id: 'hermes' }] },
      sdk: { agents: [{ id: 'antigravity' }, { id: 'claude-code' }] },
    },
    app: {
      async fetch(req) {
        seen.push({
          url: req.url,
          idempotencyKey: req.headers.get('idempotency-key'),
          body: await req.json(),
        });
        return new Response(JSON.stringify({ key: 'codex:019c1234-5678-7000-8000-000000000001' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  });

  assert.deepEqual(bridge.availableRuntimes?.(), ['codex', 'hermes', 'claude-code', 'antigravity']);
  const created = await bridge.createSession!({
    runtime: 'codex',
    title: 'Shared (native-codex) · abcd1234',
    commandId: 'cmd-1234',
  });
  assert.equal(created.sessionKey, 'codex:019c1234-5678-7000-8000-000000000001');
  assert.equal(seen.length, 1);
  assert.ok(seen[0]!.url.endsWith('/api/connector/v1/agents/codex/sessions'));
  assert.equal(seen[0]!.idempotencyKey, 'cmd-1234');
});

test('permanent sharing (hours: 0) and 1-click share-deck bundle sessions, collaboration, named layout, and pendingInvitations', async t => {
  const { PERMANENT_SHARE_UNTIL_MS } = await import('./foundation.js');
  const root = mkdtempSync(join(tmpdir(), 'aod-share-deck-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const serverCred = cert(root, 'server');
  const clientCred = cert(root, 'client');
  const port = await freePort();
  const nodeId = 'node_00000000-0000-4000-8000-000000000099';

  const deck = new DeckStore();
  const s1 = 'codex:019c1234-5678-7000-8000-000000000011';
  const s2 = 'antigravity:019c1234-5678-7000-8000-000000000022';
  const sPriv = 'codex:019c1234-5678-7000-8000-000000000099';
  deck.upsertSession({ sessionKey: s1, agentId: 'codex', source: 'codex', title: 'Backend Spec', status: 'idle' });
  deck.upsertSession({ sessionKey: s2, agentId: 'antigravity', source: 'antigravity', title: 'Frontend Board', status: 'idle' });
  deck.upsertSession({ sessionKey: sPriv, agentId: 'codex', source: 'codex', title: 'Private Notes', status: 'idle' });
  deck.addMessage({ id: 'm1', sessionKey: s1, role: 'user', text: 'spec', createdAt: 1 });
  deck.addMessage({ id: 'm2', sessionKey: s2, role: 'assistant', text: 'board', createdAt: 2 });

  const pubFile = join(root, 'fed-a.json');
  const recFile = join(root, 'fed-b.json');
  writeFileSync(pubFile, JSON.stringify({
    publication: {
      host: '127.0.0.1', port,
      cert: serverCred.cert, key: serverCred.key, ca: serverCred.cert,
      allowNativeCollaboration: true,
      defaultBudget: { payer: 'team', turnsPerDay: 50 },
    },
  }));
  writeFileSync(recFile, JSON.stringify({
    clientIdentity: { cert: clientCred.cert, key: clientCred.key, ca: clientCred.cert },
  }));

  const pubService = await startFederation(
    { file: pubFile, database: join(root, 'a.sqlite'), exportEnabled: true, importEnabled: false },
    'hub-a',
    {
      nodeId, connectionId: 'local', deck, ready: () => true,
      nativeBridge: { async sendMessage(_key, input) { return input.commandId; } },
    },
  );
  t.after(() => pubService.close());
  const recService = await startFederation(
    { file: recFile, database: join(root, 'b.sqlite'), exportEnabled: false, importEnabled: true },
    'hub-b',
  );
  t.after(() => recService.close());

  const reqAuthA = new AsyncHubMemberRequests({
    command: async () => ({ principal: { userId: 'alice', admin: true }, recoveryScope: 'a'.repeat(64) }),
  } as Pick<AsyncHubMemberOwner, 'command'>);
  const reqAuthB = new AsyncHubMemberRequests({
    command: async () => ({ principal: { userId: 'bob', admin: true }, recoveryScope: 'b'.repeat(64) }),
  } as Pick<AsyncHubMemberOwner, 'command'>);
  t.after(() => Promise.all([reqAuthA.close(), reqAuthB.close()]));

  const appA = memberHttp('hub-a', reqAuthA, pubService.mounts, pubService.dispatch,
    pubService.peers, pubService.management, nodeId, pubService.importManagement);
  const appB = memberHttp('hub-b', reqAuthB, recService.mounts, recService.dispatch,
    recService.peers, recService.management, undefined, recService.importManagement);

  const reqA = (path: string, method = 'GET', body?: unknown) => appA.request(path, {
    method,
    headers: { 'x-agentopsdeck-recovery-scope': 'a'.repeat(64), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const reqB = (path: string, method = 'GET', body?: unknown) => appB.request(path, {
    method,
    headers: { 'x-agentopsdeck-recovery-scope': 'b'.repeat(64), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  // Pair A <-> B
  const bundleA = await (await reqA('/pairing/bundle')).json() as {
    publisher: { nodeId: string; origin: string; certificatePem: string };
  };
  const bundleB = await (await reqB('/pairing/bundle')).json() as {
    hubId: string; subject: string; clientCertificatePem: string;
  };
  assert.equal((await reqA('/sharing/pairing/recipients', 'POST', {
    bindingId: 'team-ab', hubId: bundleB.hubId, subject: bundleB.subject,
    certificatePem: bundleB.clientCertificatePem, label: 'Bob Hub',
  })).status, 201);
  assert.equal((await reqB('/pairing/imports', 'POST', {
    bindingId: 'team-ab', nodeId: bundleA.publisher.nodeId, origin: bundleA.publisher.origin,
    certificatePem: bundleA.publisher.certificatePem, label: 'Alice Hub',
  })).status, 201);

  // 1-click share-deck with permanent duration (hours: 0), allowParticipation: true, friendly name
  const shareRes = await reqA('/sharing/team-ab/share-deck', 'POST', {
    name: 'Team Sprint Board',
    hours: 0,
    allowParticipation: true,
    content: {
      slots: [
        { ref: s1, floating: null, frame: null },
        { ref: s2, floating: null, frame: null },
        { ref: null, floating: null, frame: null },
      ],
      dock: { axis: 'horizontal', ratio: 0.5, first: 0, second: { axis: 'vertical', ratio: 0.5, first: 1, second: 2 } },
    },
  });
  assert.equal(shareRes.status, 201);
  const shared = await shareRes.json() as {
    id: string; revision: number; name?: string; grantedCount: number; reusedCount: number;
    grants: Array<{ id: string; alias: string; sessionKey: string; state: string }>;
  };
  assert.equal(shared.revision, 1);
  assert.equal(shared.name, 'Team Sprint Board');
  assert.equal(shared.grantedCount, 2);
  assert.equal(shared.reusedCount, 0);

  // Verify permanent expiry on A's sharing list
  const sharingA = await (await reqA('/sharing')).json() as {
    recipients: Array<{ binding: string; shares: Array<{ id: string; expires: number }> }>;
  };
  const shares = sharingA.recipients[0]?.shares ?? [];
  assert.equal(shares.length, 2);
  assert.ok(shares.every(s => s.expires === PERMANENT_SHARE_UNTIL_MS));

  // Before accept: B sees named layout + pendingInvitations, with slots still null (zero pre-accept disclosure)
  const layBefore = await (await reqB('/layouts')).json() as {
    incoming: Array<{
      binding: string; label?: string;
      layouts: Array<{ id: string; revision: number; name?: string; pendingInvitations?: string[]; content: { slots: Array<{ ref: string | null }> } }>;
    }>;
  };
  const incBefore = layBefore.incoming[0]!;
  assert.equal(incBefore.label, 'Alice Hub');
  const rowBefore = incBefore.layouts[0]!;
  assert.equal(rowBefore.name, 'Team Sprint Board');
  assert.equal(rowBefore.pendingInvitations?.length, 2);
  assert.deepEqual(rowBefore.content.slots.map(s => s.ref), [null, null, null]);

  // B accepts all pendingInvitations in 1 batch -> both mounts get auto-collaboration enabled
  const mountIds: string[] = [];
  for (const invId of rowBefore.pendingInvitations!) {
    const acc = await reqB(`/publishers/team-ab/invitations/${invId}/accept`, 'POST');
    assert.equal(acc.status, 200);
    mountIds.push((await acc.json() as { mountId: string }).mountId);
  }
  const layAfter = await (await reqB('/layouts')).json() as {
    incoming: Array<{
      layouts: Array<{ id: string; name?: string; pendingInvitations?: string[]; content: { slots: Array<{ ref: string | null }> } }>;
    }>;
  };
  const rowAfter = layAfter.incoming[0]!.layouts[0]!;
  assert.equal(rowAfter.pendingInvitations, undefined);
  assert.deepEqual(rowAfter.content.slots.map(s => s.ref), [mountIds[0], mountIds[1], null]);

  // Verify collaboration was auto-enabled on accepted mounts
  const p0 = await (await reqB(`/mounts/${mountIds[0]}/participation`)).json() as { version: number };
  assert.equal(p0.version, 1);

  // Re-sharing updated deck reuses existing permanent grants without creating duplicates
  const updateRes = await reqA('/sharing/team-ab/share-deck', 'POST', {
    id: shared.id,
    revision: 1,
    name: 'Team Sprint Board v2',
    hours: 0,
    allowParticipation: true,
    content: {
      slots: [
        { ref: s1, floating: null, frame: null },
        { ref: s2, floating: null, frame: null },
      ],
      dock: { axis: 'horizontal', ratio: 0.5, first: 0, second: 1 },
    },
  });
  assert.equal(updateRes.status, 200);
  const updated = await updateRes.json() as { revision: number; name?: string; grantedCount: number; reusedCount: number };
  assert.equal(updated.revision, 2);
  assert.equal(updated.name, 'Team Sprint Board v2');
  assert.equal(updated.grantedCount, 0);
  assert.equal(updated.reusedCount, 2);
});
