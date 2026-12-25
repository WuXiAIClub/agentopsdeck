import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildPaneFromSharedSlot, exportRawShape, exportShape, importShape, sharedCardMetaInfo } from './shared-layout.js';
import { openResourcePane, paneKey, paneSessionKey, presetWorkspace, restoreWorkspace } from './workspace-layout.js';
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

test('exportRawShape and importShape preserve all non-session card kinds with federation binding', () => {
  const nbId = crypto.randomUUID();
  const tbId = crypto.randomUUID();
  const gitId = crypto.randomUUID();
  const termId = crypto.randomUUID();
  const stackId = crypto.randomUUID();
  const source = presetWorkspace([
    { id: 'nb', kind: 'notebook', target: 'hub', resourceId: nbId },
    { id: 'tb', kind: 'taskboard', resourceId: tbId },
    { id: 'git', kind: 'git-repo-status', resourceId: gitId },
    { id: 'term', kind: 'terminal', resourceId: termId, cardConfig: { connectorId: 'conn-mac' } },
    { id: 'docker', kind: 'docker', resourceId: 'manager' },
    { id: 'quota', kind: 'antigravity-quota', resourceId: 'account', cardConfig: { connectorId: 'conn-mac', showOtherModels: false } },
    { id: 'stack', kind: 'card-stack', resourceId: stackId, stackConfig: { title: 'demo' } },
    { id: 'hub', kind: 'session-hub', resourceId: 'switcher', cardConfig: { customTitle: 'Focus', virtualMode: true, virtualMembers: ['s1'] } },
  ], 'grid');
  const raw = exportRawShape(source);
  assert.equal(raw.slots.length, 8);
  assert.ok(raw.slots.every(s => s.ref === null && s.card));
  const imported = importShape(raw, { binding: 'pigclaw-kerosaod', publisherLabel: 'Keros AOD (.58)' });
  assert.ok(validWorkspace(imported));
  assert.deepEqual(
    imported.panes.map(p => p.kind),
    ['notebook', 'taskboard', 'git-repo-status', 'terminal', 'docker', 'antigravity-quota', 'card-stack', 'session-hub'],
  );
  for (const pane of imported.panes) {
    assert.deepEqual(pane.federation, { binding: 'pigclaw-kerosaod', publisherLabel: 'Keros AOD (.58)' });
  }
  const stackPane = imported.panes.find(p => p.kind === 'card-stack');
  assert.deepEqual(stackPane?.kind === 'card-stack' ? stackPane.stackConfig : undefined, { title: 'demo' });
  const termPane = imported.panes.find(p => p.kind === 'terminal');
  assert.deepEqual(termPane?.kind === 'terminal' ? termPane.cardConfig : undefined, { connectorId: 'conn-mac' });
  const quotaPane = imported.panes.find(p => p.kind === 'antigravity-quota');
  assert.deepEqual(quotaPane?.kind === 'antigravity-quota' ? quotaPane.cardConfig : undefined, { connectorId: 'conn-mac', showOtherModels: false });
  const hubPane = imported.panes.find(p => p.kind === 'session-hub');
  assert.deepEqual(hubPane?.kind === 'session-hub' ? hubPane.cardConfig : undefined, { customTitle: 'Focus', virtualMode: true, virtualMembers: ['s1'] });
  const restored = restoreWorkspace(imported, new Set());
  assert.ok(restored);
  assert.ok(restored.panes.every(p => p.federation?.binding === 'pigclaw-kerosaod'));
  // Without federation context, legacy v1 import turns card slots into empty shared slots.
  const legacy = importShape(raw);
  assert.ok(legacy.panes.every(p => p.kind === 'shared-slot'));
});

test('buildPaneFromSharedSlot extracts a single virtual session-hub card and paneKey namespaces by federation binding', () => {
  const resourceId = crypto.randomUUID();
  const slot = {
    ref: null,
    floating: null,
    frame: { x: 0, y: 0, width: 0.5, height: 0.5 },
    card: {
      kind: 'session-hub' as const,
      resourceId,
      config: { customTitle: 'xiaoma播放器', virtualMode: true, virtualMembers: ['s1', 's2'] },
    },
  };
  assert.deepEqual(sharedCardMetaInfo(slot.card), {
    title: 'xiaoma播放器',
    isVirtualGroup: true,
    memberCount: 2,
  });
  const remotePane = buildPaneFromSharedSlot(slot, { binding: 'pigclaw-kerosaod', publisherLabel: 'Keros AOD (.58)' }, { includeFrame: false });
  assert.equal(remotePane.kind, 'session-hub');
  assert.equal(remotePane.dockFrame, undefined);
  assert.deepEqual(remotePane.federation, { binding: 'pigclaw-kerosaod', publisherLabel: 'Keros AOD (.58)' });
  assert.deepEqual(remotePane.kind === 'session-hub' ? remotePane.cardConfig : undefined, slot.card.config);

  const localPane = { id: 'local-1', kind: 'session-hub' as const, resourceId };
  assert.notEqual(paneKey(localPane), paneKey(remotePane));
  const combined = openResourcePane(presetWorkspace([localPane], 'single'), remotePane, 1440, 900);
  assert.equal(combined.panes.length, 2);
});

test('AddFederatedCardDialog loadCatalog does not depend on unstable t() or swallow aborts into empty lists', () => {
  const source = readFileSync(new URL('src/components/AddFederatedCardDialog.tsx', `file://${process.cwd()}/`), 'utf8');
  assert.match(source, /const loadCatalog = useCallback\([\s\S]*?\}, \[scope\]\);/);
  assert.doesNotMatch(source, /catch\(\(\) => \(\{ incoming: \[\] \}\)\)/);
  assert.match(source, /Promise\.allSettled/);
});
