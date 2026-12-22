import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HubStore } from './hub-store.js';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { TurnQueue } from '../commands/turn-queue.js';

// Optional trusted source checkout (apps/server/src); ordinary CI still exercises repeated recovery.
const baseline = process.env.AOD_TEST_BASELINE_SRC;
test('personal storage round trip: ' + (baseline ? 'baseline → current → baseline → current' : 'restart and repeated recovery'), async t => {
  const previous = async (name: string) => import(pathToFileURL(join(baseline!, name)).href);
  const OldHub: typeof HubStore = baseline ? (await previous('hub/hub-store.ts')).HubStore : HubStore;
  const OldQueue: typeof TurnQueue = baseline ? (await previous('commands/turn-queue.ts')).TurnQueue : TurnQueue;
  const root = mkdtempSync(join(tmpdir(), 'aod-storage-roundtrip-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const content = (id: string) => JSON.stringify({ id: 'current', name: 'Current', collapsedKeys: [],
    workspace: { version: 2, panes: [{ id, sessionKey: 'east:Y29kZXg6c2FtZQ' }], active: id,
      floating: [{ id, x: 0, y: 0, width: 0.5, height: 0.5 }] } });
  for (const [step, Hub, Queue] of [
    [0, OldHub, OldQueue], [1, HubStore, TurnQueue], [2, OldHub, OldQueue], [3, HubStore, TurnQueue],
  ] as const) {
    const hub = new Hub(join(root, 'hub.sqlite'), 'fixture');
    try {
      if (!step) hub.upsertConnection({ id: 'east', label: 'East', connectorUrl: 'https://east.invalid' });
      assert.deepEqual(hub.listConnections().map(c => c.id), ['east']);
      const layout = await hub.workspaceLayoutAsync('default', 'current');
      assert.equal(layout.revision, step);
      if (step) assert.deepEqual(JSON.parse(layout.content!), JSON.parse(content('pane-' + (step - 1))));
      hub.layouts.save('default', 'current', { revision: step, content: content('pane-' + step) });
    } finally { await hub.close(); }
    const db = new DatabaseSync(join(root, 'connector.sqlite'));
    try {
      const queue = new Queue(db);
      if (!step) {
        for (const id of ['first', 'second']) queue.enqueue('codex', { id, sessionKey: 's', createdAt: 1, payload: { text: id } });
        assert.equal(queue.start('codex', 's', 'first'), true);
        continue;
      }
      queue.recoverInterrupted('codex');
      for (const id of ['first', 'second']) assert.equal(queue.start('codex', 's', id), false);
      assert.deepEqual(queue.list('codex', 's').map(q => [q.id, q.state, q.payload]), [
        ['first', 'outcome_unknown', { text: 'first' }], ['second', 'queued', { text: 'second' }],
      ]);
    } finally { db.close(); }
  }
});

// Literal v1.0.7 aliases: using the current encoder would hide format changes.
test('personal Hub reopens local and remote connections without rebinding identical native keys', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aod-personal-'));
  const file = join(root, 'hub.sqlite');
  let store = new HubStore(file, 'fixture');
  t.after(async () => {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const local = { id: 'local', label: 'Local', environmentId: 'local', environmentLabel: 'Local',
    connectorUrl: 'https://local.invalid', status: 'enabled' as const };
  store.ensureLocalConnection(local);
  const ids = ['local', 'east', 'west'];
  const panes = ids.map((id, i) => {
    if (id !== local.id) store.upsertConnection({ id, label: id, connectorUrl: 'https://' + id + '.invalid' });
    const node = 'node_00000000-0000-4000-8000-00000000000' + (i + 1);
    store.pinConnectionNode(id, 'default', store.connectionAuthority(id, 'default')!, node);
    return { id, sessionKey: id + ':Y29kZXg6c2FtZQ' };
  });
  const content = JSON.stringify({ id: 'current', name: 'Current', collapsedKeys: [],
    workspace: { version: 2, panes, active: 'east', floating: panes.map(({ id }, i) =>
      ({ id, x: i * 0.2, y: 0, width: 0.3, height: 0.5 })) } });
  store.layouts.save('default', 'current', { revision: 0, content });
  const before = await store.workspaceLayoutAsync('default', 'current');
  assert.equal(before.revision, 1);
  assert.deepEqual(JSON.parse(before.content!).workspace.panes, panes);
  const directory = store.listConnections();
  assert.deepEqual(directory.map(c => c.id).sort(), [...ids].sort());
  await store.close();
  store = new HubStore(file, 'fixture');
  store.ensureLocalConnection(local);
  assert.deepEqual(await store.workspaceLayoutAsync('default', 'current'), before);
  const identity = (rows: typeof directory) => rows.map(({ id, kind, label, nodeId, status, connectorUrl }) =>
    ({ id, kind, label, nodeId, status, connectorUrl })).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(identity(await store.listConnectionsAsync()), identity(directory));
  for (const [i, pane] of panes.entries()) {
    const ref = store.sessionReference(pane.sessionKey);
    assert.ok(ref);
    assert.equal(ref.nodeId, directory.find(c => c.id === ids[i])!.nodeId);
    assert.deepEqual(store.resolveSessionReference(ref), { connectionId: pane.id, remoteSessionKey: 'codex:same' });
  }
  store.upsertConnection({ id: 'east', label: 'east', connectorUrl: 'https://east.invalid', status: 'disabled' });
  assert.equal(store.sessionReference(panes[1]!.sessionKey), undefined);
  for (const pane of [panes[0]!, panes[2]!]) {
    const ref = store.sessionReference(pane.sessionKey);
    assert.ok(ref);
    assert.equal(store.resolveSessionReference(ref)?.connectionId, pane.id);
  }
  assert.deepEqual(await store.workspaceLayoutAsync('default', 'current'), before);
});
