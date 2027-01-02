import assert from 'node:assert/strict';
import test from 'node:test';
import { mountedSessions } from './mounted-sessions.js';
import { mountedReads } from './mounted-reads.js';

test('concurrent panes share only in-flight reads; cancelling one keeps its sibling alive', async () => {
  const read = mountedReads<number>();
  let count = 0;
  const fetch = async (signal: AbortSignal) => { signal.throwIfAborted(); return ++count; };
  const first = new AbortController();
  const second = new AbortController();
  const a = read('alice:mount', first.signal, fetch);
  const b = read('alice:mount', second.signal, fetch);
  first.abort();
  await assert.rejects(a);
  assert.equal(await b, 1);
  assert.equal(await read('alice:mount', second.signal, fetch), 2);
  assert.deepEqual(await Promise.all(['alice','bob'].map(user => read(user, second.signal, fetch))), [3,4]);
});

const id = '00000000-0000-4000-8000-000000000001';
const signal = new AbortController().signal;
const entry = { mountId: id, readOnly: true };

test('creation batch, inventory, revocation and recovery are bound to the signed-in account', async () => {
  const second = '00000000-0000-4000-8000-000000000002';
  let epoch = 1;
  const writes: string[] = [];
  const client = mountedSessions(async path => path.endsWith('/profiles') ? { profiles: ['review'] } :
    { offers: [{ id, profile: 'review', binding: 'alice', subject: 'a', hub: 'B', expires: 123,
      status: 'active', outcome: 'unused' }], next: 12 }, () => epoch, true, async (path, _, body) => {
      writes.push(path);
      if (path.endsWith('/offers')) {
        assert.deepEqual(body, { bindings: ['alice', 'bob'], profile: 'review', hours: 24 });
        return { offers: [id, second] };
      }
      if (path.includes('/retire/')) return { revoked: true };
      return writes.length === 2 ? { state: 'unknown' } : { state: 'created', mountId: second };
    });
  assert.equal((await client.creationPage(0, signal)).offers[0]?.subject, 'a');
  await assert.rejects(client.creationPage(12, signal));
  await assert.rejects(client.issueCreation(['alice', 'alice'], 'review', 24, signal));
  await assert.rejects(client.issueCreation(['alice'], 'review', 168, signal));
  assert.equal(await client.issueCreation(['alice', 'bob'], 'review', 24, signal), 2);
  assert.equal(await client.redeemCreation('team', id, signal), undefined);
  assert.equal(await client.redeemCreation('team', id, signal), second);
  assert.equal(writes[1], writes[2]);
  assert.ok(writes[1]?.endsWith('/creation/' + id + '/' + id));
  await client.revokeCreation(id, signal);
  epoch++;
  await assert.rejects(client.redeemCreation('team', id, signal));
  assert.equal(writes.length, 4);
});

test('writer pins route, version and account across retries', async () => {
  let epoch = 1;
  const sent: unknown[] = [];
  const client = mountedSessions(async () => ({ source: 'pair', grant: id, version: 3 }), () => epoch, true,
    async (path, _, body) => {
      assert.equal(path, '/api/hub/v1/federation/mounts/' + id + '/submit');
      sent.push(body);
      if (sent.length === 1) throw new Error('lost receipt');
      return { commandId: id, messageId: id };
    });
  const writer = await client.writer(id, signal);
  assert.ok(writer);
  await assert.rejects(writer.submit('hello', id, signal));
  await writer.submit('hello', id, signal);
  assert.deepEqual(sent[0], { source: 'pair', grant: id, version: 3, text: 'hello', requestId: id });
  assert.deepEqual(sent[1], sent[0]);
  epoch++;
  await assert.rejects(writer.submit('hello', id, signal));
  assert.equal(sent.length, 2);
});

test('delivery checks use the selected source and never replay a write', async () => {
  let epoch = 1;
  let state = 'accepted';
  const client = mountedSessions(async path => {
    if (path.endsWith('/participation')) return { source: 'pair', grant: id, version: 1 };
    assert.equal(path, '/api/hub/v1/federation/mounts/' + id + '/receipts/pair/' + id + '/' + id);
    return { state };
  }, () => epoch, true);
  const writer = await client.writer(id, signal);
  assert.ok(writer);
  for (state of ['queued', 'dispatching', 'accepted', 'blocked', 'outcome_unknown'])
    assert.equal(await writer.receipt(id, signal), state);
  state = 'unexpected';
  await assert.rejects(writer.receipt(id, signal));
  epoch++;
  await assert.rejects(writer.receipt(id, signal));
});

test('search filters paired publisher and alias without reading history', async () => {
  const client = mountedSessions(async path => {
    assert.equal(path, '/api/hub/v1/federation/mounts');
    return {
      sessions: [{
        ...entry,
        publisher: 'Studio',
        publisherLabel: 'Studio Mac',
        alias: 'Design',
        title: 'Design Review',
        runtime: 'codex',
        collaborationEnabled: true,
      }],
      cursor: id,
    };
  }, () => 1, true);
  const byPublisher = await client.directory(signal, undefined, 'studio');
  assert.equal(byPublisher.sessions.length, 1);
  assert.equal(byPublisher.sessions[0]?.title, 'Design Review');
  assert.equal(byPublisher.sessions[0]?.runtime, 'codex');
  assert.equal(byPublisher.sessions[0]?.publisherLabel, 'Studio Mac');
  assert.equal(byPublisher.sessions[0]?.collaborationEnabled, true);
  assert.equal((await client.directory(signal, undefined, 'DESIGN')).sessions.length, 1);
  assert.equal((await client.directory(signal, undefined, 'codex')).sessions.length, 1);
  assert.equal((await client.directory(signal, undefined, 'other')).sessions.length, 0);
});

test('sharing actions are scoped, validate routes and never replay a failed write', async () => {
  const paths: string[] = [];
  let epoch = 0;
  const client = mountedSessions(async path => path.endsWith('/publishers') ? { publishers: ['team'] } :
    { hub: 'local', subject: 'default', recipients: [{ binding: 'team', hub: 'hub', subject: 'alice', aliases: ['design'], shares: [] }] },
    () => epoch, true, async path => {
      paths.push(path);
      if (path.endsWith('/accept')) return entry;
      if (path.includes('/revoke/')) throw Error('Unknown outcome');
      return { id };
    });
  assert.deepEqual((await client.settings(signal)).publishers, ['team']);
  await assert.rejects(client.offer('team', '..', 24, signal));
  await assert.rejects(client.accept('team', '../x', signal));
  assert.equal(await client.offer('team', 'design', 24, signal), id);
  assert.equal(await client.accept('team', id, signal), id);
  await assert.rejects(client.revoke('team', id, signal), /Unknown outcome/);
  epoch++;
  await assert.rejects(client.accept('team', id, signal), { name: 'AbortError' });
  assert.deepEqual(paths, ['/sharing/team/offer/design/24', '/publishers/team/invitations/' + id + '/accept',
    '/sharing/team/revoke/' + id].map(path => '/api/hub/v1/federation' + path));
});

test('disabled or stale views cannot fetch shared resources', async () => {
  let calls = 0;
  const client = mountedSessions(async () => { calls++; }, () => 0);
  assert.deepEqual((await client.directory(signal)).sessions, []);
  await assert.rejects(client.messages(id, signal));
  assert.equal(calls, 0);
  let epoch = 0;
  const stale = mountedSessions(async () => { epoch++; return { sessions: [] }; }, () => epoch, true);
  await assert.rejects(stale.directory(signal), { name: 'AbortError' });
  await assert.rejects(stale.messages(id, signal), { name: 'AbortError' });
  assert.equal(epoch, 1);
});

test('directory and transcript have independent validated read-only pages', async () => {
  const paths: string[] = [];
  const checkpoint = 'a'.repeat(64);
  const client = mountedSessions(async path => {
    paths.push(path);
    return path.endsWith('/mounts') ? { sessions: [{ ...entry, hidden: true }], cursor: id }
      : { messages: [{ sequence: 1, role: 'assistant', text: 'reply', hidden: true }], cursor: 1, checkpoint };
  }, () => 1, true);
  assert.deepEqual((await client.directory(signal)).sessions, [{ ...entry, kind: 'mounted' }]);
  assert.equal(paths.length, 1);
  const page = await client.messages(id, signal);
  assert.deepEqual(page.messages, [{ sequence: 1, role: 'assistant', text: 'reply' }]);
  await assert.rejects(client.messages(id, signal, page), /Invalid shared message/);
  await assert.rejects(client.messages('../private', signal));
  assert.equal(paths.length, 3);
});

test('invalid or repeated directory entries do not become personal sessions', async () => {
  for (const sessions of [[entry, entry], [{ ...entry, readOnly: false }], [{ mountId: 'local', readOnly: true }]]) {
    const client = mountedSessions(async () => ({ sessions, cursor: id }), () => 1, true);
    await assert.rejects(client.directory(signal));
  }
});

test('inbox, mount metadata, dynamic session share, preview, and pairing endpoints validate responses', async () => {
  const calls: Array<{ method: string; path: string; body?: object }> = [];
  const client = mountedSessions(
    async path => {
      calls.push({ method: 'GET', path });
      if (path.endsWith('/inbox')) {
        return {
          invitations: [{ binding: 'team', id, alias: 'dev-chat', expires: 9999999999999, title: 'Dev Chat', runtime: 'hermes', collaborationAvailable: true }],
          creationOffers: [{ binding: 'team', id, profile: 'native-hermes', expires: 9999999999999 }],
          offlineBindings: [],
        };
      }
      if (path.endsWith('/meta')) {
        return { publisher: 'team', alias: 'dev-chat', title: 'Dev Chat', runtime: 'hermes', collaborationEnabled: true, collaborationAvailable: true };
      }
      if (path.endsWith('/sharing/sessions')) {
        return { sessions: [{ sessionKey: 'hermes:main', title: 'Main Hermes', runtime: 'hermes' }] };
      }
      if (path.endsWith('/pairing/bundle')) {
        return { hubId: 'hub-a', subject: 'alice', publisher: { nodeId: 'node-1', origin: 'https://127.0.0.1:9443', certificatePem: 'PEM' } };
      }
      throw new Error('Unexpected GET ' + path);
    },
    () => 1,
    true,
    async (path, _sig, body, method = 'POST') => {
      calls.push({ method, path, ...(body ? { body } : {}) });
      if (path.endsWith('/sharing/preview')) {
        return {
          binding: 'team', hub: 'hub-b', subject: 'alice', hours: 24, includesHistory: true,
          excludes: ['attachments', 'tools', 'approvals'],
          items: [{ sessionKey: 'hermes:main', shareable: true, title: 'Main Hermes', runtime: 'hermes', existingAccepted: false, existingPending: false, collaborationAvailable: true, scope: 'collaborate' }],
        };
      }
      if (path.endsWith('/offer-session')) return { id, alias: 'hermes-main' };
      if (path.includes('/pairing/recipients') && method === 'POST') return { binding: 'alice', allowFullProxy: false };
      if (path.includes('/pairing/recipients') && method === 'PATCH') return { binding: 'alice', allowFullProxy: true };
      if (path.includes('/pairing/recipients') && method === 'DELETE') return { removed: true };
      if (path.includes('/pairing/imports') && method === 'POST') return { binding: 'from-a' };
      if (path.includes('/pairing/imports') && method === 'DELETE') return { removed: true };
      throw new Error('Unexpected write ' + method + ' ' + path);
    },
  );

  const inbox = await client.inbox(signal);
  assert.equal(inbox.invitations[0]?.title, 'Dev Chat');
  assert.equal(inbox.creationOffers[0]?.profile, 'native-hermes');

  const meta = await client.mountMeta(id, signal);
  assert.equal(meta.title, 'Dev Chat');
  assert.equal(meta.collaborationEnabled, true);

  const sessions = await client.localSessions(signal);
  assert.equal(sessions[0]?.sessionKey, 'hermes:main');

  const preview = await client.previewShare('team', ['hermes:main'], 24, true, signal);
  assert.equal(preview.items[0]?.shareable, true);

  const offered = await client.offerSession('team', 'hermes:main', 24, { allowParticipation: true }, signal);
  assert.equal(offered.id, id);

  const bundle = await client.pairingBundle(signal);
  assert.equal(bundle.publisher?.nodeId, 'node-1');

  await client.addRecipientPairing({ bindingId: 'alice', hubId: 'hub-b', subject: 'alice', certificatePem: 'PEM', allowFullProxy: false }, signal);
  await client.setRecipientFullProxy('alice', true, signal);
  await client.removeRecipientPairing('alice', signal);
  await client.addImportPairing({ bindingId: 'from-a', nodeId: 'node-1', origin: 'https://127.0.0.1:9443', certificatePem: 'PEM' }, signal);
  await client.removeImportPairing('from-a', signal);
  assert.ok(calls.some(c => c.method === 'PATCH' && c.path.endsWith('/pairing/recipients/alice/proxy')));
  assert.ok(calls.some(c => c.method === 'DELETE' && c.path.endsWith('/pairing/recipients/alice')));
  assert.ok(calls.some(c => c.method === 'DELETE' && c.path.endsWith('/pairing/imports/from-a')));
});

test('mountedSessions stream parses status/delta/reset/revoked and falls back on 404', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const signal = new AbortController().signal;
  const makeStream = (chunks: string[]) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });

  const events: Array<{ type: string; etag?: string; unchangedCount?: number }> = [];
  const client = mountedSessions(
    async () => ({}),
    () => 1,
    true,
    undefined,
    async path => {
      assert.equal(path, `/api/hub/v1/federation/mounts/${id}/stream?since=${'a'.repeat(24)}`);
      return makeStream([
        ': ping\n\n',
        `event: status\ndata: {"revision":5,"etag":"${'a'.repeat(24)}","running":true,"capabilities":{"attachments":true,"compact":false,"interrupt":true}}\n\n`,
        `event: delta\ndata: {"revision":6,"baseEtag":"${'a'.repeat(24)}","etag":"${'b'.repeat(24)}","unchangedCount":2,"upsert":[{"id":"m3","role":"user","text":"hi","sessionKey":"federated:${id}","createdAt":3}],"total":3,"session":null,"running":true,"capabilities":{"attachments":true,"compact":false,"interrupt":true}}\n\n`,
        `event: reset\ndata: {"etag":"${'c'.repeat(24)}"}\n\n`,
      ]);
    },
  );
  const outcome = await client.stream(id, 'a'.repeat(24), signal, ev => {
    events.push({ type: ev.type, ...(ev.type !== 'revoked' && ev.etag ? { etag: ev.etag } : {}), ...(ev.type === 'delta' ? { unchangedCount: ev.unchangedCount } : {}) });
  });
  assert.equal(outcome, 'reset');
  assert.deepEqual(events, [
    { type: 'status', etag: 'a'.repeat(24) },
    { type: 'delta', etag: 'b'.repeat(24), unchangedCount: 2 },
    { type: 'reset', etag: 'c'.repeat(24) },
  ]);

  const fallbackClient = mountedSessions(async () => ({}), () => 1, true, undefined, async () => new Response(null, { status: 404 }));
  assert.equal(await fallbackClient.stream(id, undefined, signal, () => undefined), 'unsupported');

  const revokedClient = mountedSessions(async () => ({}), () => 1, true, undefined, async () => new Response(null, { status: 403 }));
  assert.equal(await revokedClient.stream(id, undefined, signal, () => undefined), 'revoked');

  const grant = '22222222-2222-4222-8222-222222222222';
  const writerClient = mountedSessions(async () => ({}), () => 1, true, undefined, async () => makeStream([
    `event: status\ndata: {"revision":7,"etag":"${'d'.repeat(24)}","running":false,"capabilities":{"attachments":true,"compact":true,"interrupt":true},"participation":{"source":"pair","grant":"${grant}","version":3}}\n\n`,
  ]));
  let seenParticipation: unknown;
  await writerClient.stream(id, 'd'.repeat(24), signal, ev => {
    if (ev.type === 'status') seenParticipation = ev.participation;
  });
  assert.deepEqual(seenParticipation, { source: 'pair', grant, version: 3 });
  const builtWriter = writerClient.writerFromParticipation(id, seenParticipation as Parameters<typeof writerClient.writerFromParticipation>[1]);
  assert.equal(builtWriter?.source, 'pair');
  assert.equal(writerClient.writerFromParticipation(id, null), undefined);
});

test('mountedSessions parses relayOrigin and sends transport https-signed on import pairing', async () => {
  const signal = new AbortController().signal;
  const writes: Array<{ path: string; body?: object; method?: string }> = [];
  const client = mountedSessions(
    async path => {
      if (path.endsWith('/pairing/bundle')) {
        return {
          hubId: 'hub-a',
          subject: 'alice',
          publisher: { nodeId: 'node-1', origin: 'https://192.0.2.58:8795', relayOrigin: 'https://hub-a.example.com', certificatePem: 'PEM' },
        };
      }
      return {
        publishers: ['cf-pair'],
        imports: [{ binding: 'cf-pair', nodeId: 'node-1', origin: 'https://hub-a.example.com', transport: 'https-signed', dynamic: true }],
        recipients: [],
        hub: 'hub-b',
        subject: 'bob',
      };
    },
    () => 1,
    true,
    async (path, _s, body, method) => {
      writes.push({ path, ...(body ? { body } : {}), ...(method ? { method } : {}) });
      return { binding: 'cf-pair' };
    },
  );
  const bundle = await client.pairingBundle(signal);
  assert.equal(bundle.publisher?.relayOrigin, 'https://hub-a.example.com');
  const st = await client.settings(signal);
  assert.equal(st.imports[0]?.transport, 'https-signed');
  await client.addImportPairing({ bindingId: 'cf-pair', nodeId: 'node-1', origin: 'https://hub-a.example.com', transport: 'https-signed' }, signal);
  assert.deepEqual(writes[0]?.body, {
    bindingId: 'cf-pair',
    nodeId: 'node-1',
    origin: 'https://hub-a.example.com',
    transport: 'https-signed',
  });
});

test('mountedSessions parses creationPolicy, fetches creationCapabilities, and creates direct sessions', async () => {
  const signal = new AbortController().signal;
  const mountId = '33333333-3333-4333-8333-333333333333';
  const reqId = '44444444-4444-4444-8444-444444444444';
  const writes: Array<{ path: string; body?: object | undefined; method?: string | undefined }> = [];
  const client = mountedSessions(
    async path => {
      if (path.endsWith('/publishers')) return { publishers: ['pair-a'] };
      if (path.endsWith('/sharing')) {
        return {
          hub: 'hub-b',
          subject: 'bob',
          imports: [{ binding: 'pair-a', nodeId: 'node-a', origin: 'https://a.example.com', dynamic: true }],
          recipients: [{
            binding: 'pair-c',
            hub: 'hub-c',
            subject: 'carol',
            allowFullProxy: false,
            creationPolicy: {
              enabled: true,
              allowedRuntimes: ['codex'],
              maxSessionsPerDay: 5,
              maxActiveSessions: 3,
              autoParticipate: true,
              defaultShareHours: 0,
            },
            aliases: [],
            shares: [],
          }],
        };
      }
      if (path.endsWith('/publishers/pair-a/creation/capabilities')) {
        return {
          enabled: true,
          runtimes: ['codex'],
          profiles: [{ id: 'native-codex', runtime: 'codex' }],
          remainingToday: 4,
          maxSessionsPerDay: 5,
          activeCount: 1,
          maxActiveSessions: 3,
          autoParticipate: true,
        };
      }
      throw new Error('Unexpected GET ' + path);
    },
    () => 1,
    true,
    async (path, _s, body, method) => {
      writes.push({ path, body, method });
      return { state: 'created', grant: reqId, alias: 'created-1', mountId };
    },
  );
  const st = await client.settings(signal);
  assert.equal(st.recipients[0]?.creationPolicy?.enabled, true);
  const caps = await client.creationCapabilities('pair-a', signal);
  assert.equal(caps.enabled, true);
  assert.equal(caps.remainingToday, 4);
  assert.equal(caps.profiles?.[0]?.id, 'native-codex');
  const createdMount = await client.createDirectSession('pair-a', 'native-codex', signal, reqId);
  assert.equal(createdMount, mountId);
  assert.equal(writes[0]?.path, '/api/hub/v1/federation/publishers/pair-a/creation/direct');
  assert.deepEqual(writes[0]?.body, { profileId: 'native-codex', requestId: reqId });
});
