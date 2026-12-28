import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverTests, runSourceTests } from './run-source-tests.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const CROSS_MODULE_TESTS = new Map([
  ['index.ts', ['lifecycle/process-entrypoint.test.ts']],
  ['auth/host-guard.ts', ['lifecycle/process-entrypoint.test.ts']],
  ['lifecycle/process-faults.ts', ['lifecycle/process-entrypoint.test.ts']],
  ['hub/event-stream.ts', ['hub/event-stream.test.ts', 'routes/hub.test.ts']],
  ['hub/event-broker.ts', ['hub/event-broker.test.ts', 'routes/hub.test.ts']],
  ['hub/delivery-page.ts', ['hub/event-stream.test.ts', 'routes/hub.test.ts']],
  ['routes/hub.ts', ['routes/hub.test.ts']],
]);

const DIRECTORY_FALLBACK_TESTS = new Map([
  ['federation/', ['federation/native-federation.test.ts', 'federation/member-http.test.ts']],
  ['antigravity/', ['antigravity/quota-guard.test.ts']],
  ['system/', ['system/self-update.test.ts']],
  ['messages/', ['messages/artifact-temp-approval.test.ts']],
]);

export function selectChangedServerTests(changedPaths, discoveredServerTests, maxFiles = 40) {
  const discovered = new Set(discoveredServerTests.map(path => path.replaceAll('\\', '/')));
  const direct = new Set();
  const related = new Set();

  for (const rawPath of changedPaths) {
    const normalized = String(rawPath).trim().replaceAll('\\', '/');
    if (!normalized.startsWith('apps/server/src/') || !normalized.endsWith('.ts')) continue;
    const rel = normalized.slice('apps/server/src/'.length);
    if (discovered.has(rel)) {
      direct.add(rel);
      continue;
    }
    let matchedAny = false;
    const extra = CROSS_MODULE_TESTS.get(rel);
    if (extra) {
      for (const candidate of extra) {
        if (discovered.has(candidate)) {
          direct.add(candidate);
          matchedAny = true;
        }
      }
    }
    const slash = rel.lastIndexOf('/');
    const dir = slash === -1 ? '' : rel.slice(0, slash + 1);
    const stem = (slash === -1 ? rel : rel.slice(slash + 1)).replace(/\.ts$/, '');
    const exactTest = `${dir}${stem}.test.ts`;
    if (discovered.has(exactTest)) {
      direct.add(exactTest);
      matchedAny = true;
    }
    const prefix = `${dir}${stem}-`;
    for (const candidate of discovered) {
      if (candidate.startsWith(prefix)) {
        related.add(candidate);
        matchedAny = true;
      }
    }
    if (!matchedAny) {
      for (const [dirPrefix, fallbacks] of DIRECTORY_FALLBACK_TESTS) {
        if (rel.startsWith(dirPrefix)) {
          for (const candidate of fallbacks) {
            if (discovered.has(candidate)) related.add(candidate);
          }
        }
      }
    }
  }

  const ordered = [
    ...[...direct].sort(),
    ...[...related].filter(file => !direct.has(file)).sort(),
  ];
  return ordered.slice(0, maxFiles);
}

function readChangedFiles(baseRef) {
  try {
    const output = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], {
      cwd: repository,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return output.split('\n').map(line => line.trim()).filter(Boolean);
  } catch {
    const output = execFileSync('git', ['diff', '--name-only', `${baseRef}`, 'HEAD'], {
      cwd: repository,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return output.split('\n').map(line => line.trim()).filter(Boolean);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const baseIdx = process.argv.indexOf('--base');
  const baseRef = baseIdx >= 0 && process.argv[baseIdx + 1]
    ? process.argv[baseIdx + 1]
    : (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/dev');
  const changed = readChangedFiles(baseRef);
  const discovered = await discoverTests(join(repository, 'apps/server/src'));
  const selected = selectChangedServerTests(changed, discovered);
  if (!selected.length) {
    console.log(`dev-fast-check server tests: 0 affected files for ${changed.length} changed paths against ${baseRef}`);
  } else {
    console.log(`dev-fast-check server tests: running ${selected.length} targeted files against ${baseRef}`);
    await runSourceTests('server', selected);
  }
}
