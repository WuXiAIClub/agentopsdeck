import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { HubProjectError, HubProjectsStore, migrateHubProjects } from './hub-projects.js';

function createStore(initialTime = 1_700_000_000_000) {
  let clock = initialTime;
  const db = new DatabaseSync(':memory:');
  const store = new HubProjectsStore(db, () => ++clock);
  return { db, store };
}

test('migrateHubProjects is idempotent', () => {
  const db = new DatabaseSync(':memory:');
  migrateHubProjects(db);
  migrateHubProjects(db);
  const tables = db.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'hub_%' ORDER BY name
  `).all() as Array<{ name: string }>;
  assert.deepEqual(tables.map(t => t.name), [
    'hub_project_environments',
    'hub_project_slots',
    'hub_projects',
    'hub_session_project_bindings',
  ]);
  db.close();
});

test('CRUD, slug conflicts, optimistic revision conflicts, and owner isolation', () => {
  const { db, store } = createStore();
  try {
    const created = store.createProject('user-a', {
      slug: 'alpha',
      name: 'Alpha Project',
      description: 'Core monorepo',
    });
    assert.ok(created.projectId.startsWith('proj_'));
    assert.equal(created.slug, 'alpha');
    assert.equal(created.defaultSlotId, 'main');
    assert.equal(created.revision, 1);
    assert.equal(created.slots.length, 1);
    assert.equal(created.slots[0]!.isPrimary, true);

    assert.throws(
      () => store.createProject('user-a', { slug: 'alpha', name: 'Duplicate' }),
      (err: unknown) => err instanceof HubProjectError && err.code === 'project_slug_conflict' && err.status === 409,
    );

    // Same slug allowed for different owner
    const otherOwner = store.createProject('user-b', { slug: 'alpha', name: 'User B Alpha' });
    assert.equal(otherOwner.ownerUserId, 'user-b');
    assert.equal(store.getProject('user-a', otherOwner.projectId), undefined);
    assert.equal(store.listProjects('user-a').length, 1);
    assert.equal(store.listProjects('user-b').length, 1);

    const updated = store.updateProject('user-a', created.projectId, {
      name: 'Alpha Renamed',
      expectedRevision: 1,
    });
    assert.equal(updated.name, 'Alpha Renamed');
    assert.equal(updated.revision, 2);

    assert.throws(
      () => store.updateProject('user-a', created.projectId, { name: 'Stale', expectedRevision: 1 }),
      (err: unknown) => err instanceof HubProjectError && err.code === 'project_revision_conflict' && err.status === 409,
    );
  } finally {
    db.close();
  }
});

test('slot and environment upsert/delete and last-slot guard', () => {
  const { db, store } = createStore();
  try {
    const project = store.createProject('user-a', {
      slug: 'multi',
      name: 'Multi Slot',
    });

    assert.throws(
      () => store.deleteSlot('user-a', project.projectId, 'main'),
      (err: unknown) => err instanceof HubProjectError && err.code === 'cannot_delete_last_slot' && err.status === 400,
    );

    const withDocs = store.upsertSlot('user-a', project.projectId, {
      slotId: 'docs',
      label: 'Docs',
      readOnly: true,
      sortOrder: 1,
    });
    assert.equal(withDocs.slots.length, 2);

    const withEnv = store.upsertEnvironment('user-a', project.projectId, {
      envId: 'mac-dev',
      connectionId: 'conn-mac',
      label: 'MacBook',
      platform: 'darwin',
      slotPaths: {
        main: '/Users/dev/multi',
        docs: '/Users/dev/multi-docs',
      },
    });
    assert.equal(withEnv.environments.length, 1);

    const roots = store.listProjectFileRoots('user-a', project.projectId);
    assert.equal(roots.length, 2);
    assert.equal(roots[0]!.logicalUri, 'project://main');
    assert.equal(roots[1]!.logicalUri, 'project://docs');
    assert.equal(roots[1]!.readOnly, true);

    const afterDeleteSlot = store.deleteSlot('user-a', project.projectId, 'docs');
    assert.equal(afterDeleteSlot.slots.length, 1);

    const afterDeleteEnv = store.deleteEnvironment('user-a', project.projectId, 'mac-dev');
    assert.equal(afterDeleteEnv.environments.length, 0);
  } finally {
    db.close();
  }
});

test('session bindings, resolveSessionWorkspace, promote, handover, and cascade delete', () => {
  const { db, store } = createStore();
  try {
    const project = store.createProject('user-a', {
      slug: 'app',
      name: 'App',
      defaultEnvId: 'mac',
      defaultSlotId: 'web',
      slots: [
        { slotId: 'web', label: 'Web', isPrimary: true, sortOrder: 0 },
        { slotId: 'api', label: 'API', isPrimary: false, sortOrder: 1 },
      ],
      environments: [
        {
          envId: 'mac',
          connectionId: 'conn-mac',
          label: 'Mac Studio',
          platform: 'darwin',
          slotPaths: {
            web: '/Users/dev/app/web',
            api: '/Users/dev/app/api',
          },
        },
      ],
    });

    const parent = store.bindSession('user-a', 'sess-parent', {
      projectId: project.projectId,
      envId: 'mac',
      primarySlotId: 'web',
    });
    assert.equal(parent.sessionKind, 'standard');

    const child = store.bindSession('user-a', 'sess-child', {
      projectId: project.projectId,
      envId: 'mac',
      primarySlotId: 'api',
      sessionKind: 'ephemeral_subagent',
      parentHubSessionId: 'sess-parent',
    });
    assert.equal(child.sessionKind, 'ephemeral_subagent');

    const resolved = store.resolveSessionWorkspace('user-a', 'sess-parent');
    assert.ok(resolved);
    assert.equal(resolved.cwd, '/Users/dev/app/web');
    assert.deepEqual(resolved.companionDirectories, ['/Users/dev/app/api']);
    assert.ok(resolved.topologyContext.includes('App (app)'));

    const promoted = store.promoteSubagentSession('user-a', 'sess-child');
    assert.equal(promoted?.sessionKind, 'promoted_subagent');

    store.recordHandoverLink('user-a', 'sess-parent', 'sess-child');
    assert.equal(store.getSessionBinding('user-a', 'sess-parent')?.handedOverTo, 'sess-child');
    assert.equal(store.getSessionBinding('user-a', 'sess-child')?.handedOverFrom, 'sess-parent');

    assert.equal(store.listSessionBindings('user-a', { projectId: project.projectId }).length, 2);
    assert.equal(store.listSessionBindings('user-a', { parentHubSessionId: 'sess-parent' }).length, 1);

    // Deleting project clears binding references instead of deleting binding rows
    assert.equal(store.deleteProject('user-a', project.projectId), true);
    const afterDelete = store.getSessionBinding('user-a', 'sess-parent');
    assert.ok(afterDelete);
    assert.equal(afterDelete.projectId, undefined);
    assert.equal(afterDelete.envId, undefined);
    assert.equal(afterDelete.primarySlotId, undefined);
  } finally {
    db.close();
  }
});
