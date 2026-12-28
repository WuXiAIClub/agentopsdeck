import assert from 'node:assert/strict';
import test from 'node:test';
import { selectChangedServerTests } from './ci-dev-server-tests.mjs';

const discovered = [
  'codex/app-server.test.ts',
  'codex/app-server-completion-security.test.ts',
  'projection/deck-store.test.ts',
  'lifecycle/process-entrypoint.test.ts',
  'hub/event-stream.test.ts',
  'hub/event-broker.test.ts',
  'routes/hub.test.ts',
  'federation/native-federation.test.ts',
];

test('selectChangedServerTests maps changed source files to sibling, stem-matched, and cross-module server tests', () => {
  assert.deepEqual(
    selectChangedServerTests(['apps/server/src/codex/app-server.ts'], discovered),
    ['codex/app-server.test.ts', 'codex/app-server-completion-security.test.ts'],
  );
  assert.deepEqual(
    selectChangedServerTests(['apps/server/src/projection/deck-store.ts'], discovered),
    ['projection/deck-store.test.ts'],
  );
  assert.deepEqual(
    selectChangedServerTests(['apps/server/src/auth/host-guard.ts'], discovered),
    ['lifecycle/process-entrypoint.test.ts'],
  );
  assert.deepEqual(
    selectChangedServerTests(['apps/server/src/hub/event-stream.ts'], discovered),
    ['hub/event-stream.test.ts', 'routes/hub.test.ts'],
  );
  assert.deepEqual(
    selectChangedServerTests(['apps/web/src/main.tsx', 'README.md'], discovered),
    [],
  );
});

test('selectChangedServerTests prioritizes direct tests within maxFiles cap', () => {
  const result = selectChangedServerTests(
    ['apps/server/src/codex/app-server.ts', 'apps/server/src/federation/native-federation.test.ts'],
    discovered,
    2,
  );
  assert.deepEqual(result, ['codex/app-server.test.ts', 'federation/native-federation.test.ts']);
});

test('selectChangedServerTests falls back to directory suites when a helper has no direct test file', () => {
  const result = selectChangedServerTests(
    ['apps/server/src/federation/helper-without-test.ts'],
    discovered,
  );
  assert.deepEqual(result, ['federation/native-federation.test.ts']);
});
