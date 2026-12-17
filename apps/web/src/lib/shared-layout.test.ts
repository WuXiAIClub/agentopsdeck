import assert from 'node:assert/strict';
import test from 'node:test';
import { exportShape, importShape } from './shared-layout.js';
import { openResourcePane, paneSessionKey, presetWorkspace, restoreWorkspace } from './workspace-layout.js';
import { parseSavedLayouts, restoreSavedLayout, validWorkspace } from './saved-layouts.js';
import { fileCardPaneResource } from './workspace-file-card-pane.js';

test('sharing strips private resources, focus, files and existing mounts; receiving only constructs resource panes', async () => {
  const id = crypto.randomUUID();
  const source = presetWorkspace([
    { id: 'owner', sessionKey: 'allowed', fileLinks: ['secret-file'] },
    { id: 'private', sessionKey: 'private-session' },
    { id: 'terminal', kind: 'terminal', resourceId: crypto.randomUUID() },
    { id: 'mount', kind: 'mounted-chat', resourceId: id },
  ], 'grid');
  const shape = exportShape(source, ['allowed', id]);
  assert.deepEqual(shape.slots.map(s => s.ref), ['allowed', null, null, null]);
  assert.doesNotMatch(JSON.stringify(shape), /secret|private|terminal|active|owner/);
  shape.slots[0]!.ref = id;
  const copy = importShape(shape);
  assert.ok(validWorkspace(copy));
  assert.deepEqual(copy.panes.map(p => p.kind), ['mounted-chat', 'shared-slot', 'shared-slot', 'shared-slot']);
  for (const pane of copy.panes) {
    assert.equal(paneSessionKey(pane), undefined);
    assert.equal(await fileCardPaneResource(pane), undefined);
  }
  assert.deepEqual(restoreWorkspace(copy, new Set()), copy);
  assert.deepEqual(exportShape(copy, [id]).slots.map(s => s.ref), [null, null, null, null]);
});

test('personal and shared panes save together and restore independently of access', () => {
  const local = presetWorkspace([{ id: 'mine', sessionKey: 'personal' }], 'single');
  const resourceId = crypto.randomUUID();
  const mixed = openResourcePane(local, { id: 'added', kind: 'mounted-chat', resourceId }, 1200, 900);
  const [saved] = parseSavedLayouts(JSON.stringify([{ id: 'example', name: 'example', workspace: mixed, collapsedKeys: [] }]));
  assert.ok(saved);
  const restored = restoreSavedLayout(saved, new Set(['personal']), local);
  assert.equal(restored.workspace?.panes.length, 2);
  assert.equal(restored.workspace?.panes[0]?.id, 'mine');
  assert.equal(restored.workspace?.panes[1]?.kind, 'mounted-chat');
  assert.equal(local.panes.length, 1);
});

test('floating geometry survives; corrupt references and invalid splits fail closed', () => {
  const floating = { x: 0.1, y: 0.2, width: 0.5, height: 0.5 };
  const slot = { floating, ref: crypto.randomUUID(), frame: null };
  assert.equal(importShape({ slots: [slot], dock: null }).floating[0]?.width, 0.5);
  assert.throws(() => importShape({ slots: [{ ...slot, ref: 'local:personal' }], dock: null }));
  assert.throws(() => importShape({ slots: [slot], dock: 0 }));
});
