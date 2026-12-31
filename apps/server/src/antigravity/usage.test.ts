import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAntigravityUsageReader, parseAntigravityUsage } from './usage.js';

const weekly = { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.975, reset_time: '2026-12-01T12:36:49Z' };
const fiveHours = { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: null };
const payload = (...buckets: unknown[]) => JSON.stringify({ status: 'SUCCESS', response: 'do not project this text',
  command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', description: 'do not project this text', buckets }] } } });

test('projects only structured quota fields and preserves exhausted and unknown values', () => {
  assert.deepEqual(parseAntigravityUsage(payload(weekly, fiveHours), 123), { sampledAt: 123, groups: [{ name: 'Gemini Models', windows: [
    { id: weekly.id, window: 'weekly', remainingFraction: 0.975, resetAt: Date.parse(weekly.reset_time) },
    { id: fiveHours.id, window: '5h', remainingFraction: 0, resetAt: null },
  ] }] });
  for (const invalid of ['not JSON', '{}', payload(weekly, weekly), payload({ ...weekly, remaining_fraction: 1.1 }),
    payload({ ...weekly, reset_time: 'tomorrow' }), payload({ ...weekly, window: '\u202e5h' })]) {
    assert.throws(() => parseAntigravityUsage(invalid, 123), { message: 'antigravity_usage_unavailable' });
  }
});

const supportedPosix = { skip: process.platform !== 'linux' && process.platform !== 'darwin' };

test('quota queries run in the verified private home and share one bounded cached result', supportedPosix, async context => {
  const homeDirectory = await mkdtemp(join(tmpdir(), 'aod-agy-usage-'));
  context.after(() => rm(homeDirectory, { recursive: true, force: true }));
  const command = join(homeDirectory, 'agy-fixture'), workspace = join(homeDirectory, 'workspace');
  for (const name of ['config', 'cache', 'data', 'tmp', 'workspace']) await mkdir(join(homeDirectory, name), { mode: 0o700 });
  await writeFile(command, `#!${process.execPath}\nconst assert = require('node:assert/strict');\n`
    + `assert.deepEqual(process.argv.slice(2), ['--output-format', 'json', '-p', '/usage']);\n`
    + `assert.equal(process.cwd(), process.env.HOME);\nassert.equal(process.env.XDG_CONFIG_HOME, process.env.HOME + '/config');\n`
    + `require('node:fs').appendFileSync('fixture-count', 'call\\n');\nconsole.log(${JSON.stringify(payload(weekly))});\n`, { mode: 0o700 });
  const reader = createAntigravityUsageReader({ homeDirectory, command, workspace, startupTimeoutMs: 15_000 });
  const [first, second] = await Promise.all([reader(), reader()]);
  assert.deepEqual(first, second);
  assert.deepEqual(await reader(), first);
  assert.equal(await readFile(join(homeDirectory, 'fixture-count'), 'utf8'), 'call\n');
  await assert.rejects(createAntigravityUsageReader({ homeDirectory, command: `${command}-missing`, workspace, startupTimeoutMs: 15_000 })(),
    { message: 'antigravity_usage_unavailable' });
});

test('quota reader serves last known cached usage on transient refresh failure after TTL', supportedPosix, async context => {
  const homeDirectory = await mkdtemp(join(tmpdir(), 'aod-agy-usage-stale-'));
  context.after(() => rm(homeDirectory, { recursive: true, force: true }));
  const command = join(homeDirectory, 'agy-fixture'), workspace = join(homeDirectory, 'workspace');
  for (const name of ['config', 'cache', 'data', 'tmp', 'workspace']) await mkdir(join(homeDirectory, name), { mode: 0o700 });
  await writeFile(command, `#!${process.execPath}\nconst fs = require('node:fs');\n`
    + `const count = fs.existsSync('calls') ? fs.readFileSync('calls', 'utf8').split('\\n').filter(Boolean).length : 0;\n`
    + `fs.appendFileSync('calls', '1\\n');\n`
    + `if (count > 0) process.exit(1);\n`
    + `console.log(${JSON.stringify(payload(weekly))});\n`, { mode: 0o700 });
  let clock = 1000;
  const reader = createAntigravityUsageReader({ homeDirectory, command, workspace, startupTimeoutMs: 15_000 }, () => clock);
  const first = await reader();
  assert.equal(first.groups[0]?.name, 'Gemini Models');
  clock += 35_000;
  // Stale-while-revalidate returns cached usage immediately while triggering background refresh.
  const fallback = await reader();
  assert.deepEqual(fallback, first);
  for (let i = 0; i < 40; i++) {
    const raw = await readFile(join(homeDirectory, 'calls'), 'utf8').catch(() => '');
    if (raw.trim().split('\n').filter(Boolean).length >= 2) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal((await readFile(join(homeDirectory, 'calls'), 'utf8')).trim().split('\n').length, 2);
  // While within failure backoff, repeated reads keep serving cached usage without respawning.
  clock += 1_000;
  assert.deepEqual(await reader(), first);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await readFile(join(homeDirectory, 'calls'), 'utf8')).trim().split('\n').length, 2);
});
