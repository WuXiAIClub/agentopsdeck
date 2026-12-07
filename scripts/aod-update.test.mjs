import assert from 'node:assert/strict';
import test from 'node:test';
import {
  channelToBranch,
  parseCliArgs,
  parseLsRemoteTags,
  runAodUpdate,
  selectLatestChannelTag,
} from './aod-update.mjs';

test('parseCliArgs parses stable/preview channel flags and rejects invalid channels', () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.channel, 'stable');
  assert.equal(defaults.mode, 'check');

  const previewApply = parseCliArgs(['--channel', 'preview', '--apply', '--dry-run', '--json']);
  assert.equal(previewApply.channel, 'preview');
  assert.equal(previewApply.mode, 'apply');
  assert.equal(previewApply.dryRun, true);
  assert.equal(previewApply.json, true);

  assert.equal(channelToBranch('stable'), 'main');
  assert.equal(channelToBranch('preview'), 'dev');
  assert.throws(() => parseCliArgs(['--channel', 'nightly']), /Expected stable or preview/);
});

test('selectLatestChannelTag separates stable tags from preview tags', () => {
  const remoteOut = [
    '1111111111111111111111111111111111111111\trefs/tags/v1.0.3',
    '2222222222222222222222222222222222222222\trefs/tags/v1.0.4.001',
    '3333333333333333333333333333333333333333\trefs/tags/v1.0.4.002',
  ].join('\n');
  const parsed = parseLsRemoteTags(remoteOut);
  assert.equal(selectLatestChannelTag(parsed, 'stable')?.tag, 'v1.0.3');
  assert.equal(selectLatestChannelTag(parsed, 'preview')?.tag, 'v1.0.4.002');
});

test('runAodUpdate checks and applies preview channel updates with fallback branch creation', () => {
  const commands = [];
  const run = (file, args) => {
    commands.push([file, ...args]);
    const joined = args.join(' ');
    if (joined.includes('rev-parse HEAD')) return '1111111111111111111111111111111111111111\n';
    if (joined.includes('rev-parse origin/dev')) return '3333333333333333333333333333333333333333\n';
    if (joined.includes('rev-list')) return '0\t4\n';
    if (joined.includes('status --porcelain')) return '';
    if (joined.includes('tag --points-at HEAD')) return 'v1.0.3\n';
    if (joined.includes('ls-remote --tags')) {
      return [
        '1111111111111111111111111111111111111111\trefs/tags/v1.0.3',
        '3333333333333333333333333333333333333333\trefs/tags/v1.0.4.002',
      ].join('\n');
    }
    if (joined.includes('rev-parse --abbrev-ref HEAD')) return 'main\n';
    if (file === 'git' && args.includes('checkout') && !args.includes('-B')) {
      throw new Error("pathspec 'dev' did not match");
    }
    return '';
  };

  const checked = runAodUpdate(parseCliArgs(['--channel=preview', '--check']), { run });
  assert.equal(checked.channel, 'preview');
  assert.equal(checked.branch, 'dev');
  assert.equal(checked.behindCount, 4);
  assert.equal(checked.latestTag, 'v1.0.4.002');
  assert.equal(checked.applied, false);

  const applied = runAodUpdate(parseCliArgs(['--channel=preview', '--apply']), { run });
  assert.equal(applied.applied, true);
  assert.ok(commands.some(cmd => cmd[0] === 'git' && cmd.includes('-B') && cmd.includes('dev')));
  assert.ok(commands.some(cmd => cmd[0] === 'pnpm' && cmd.includes('install')));
  assert.ok(commands.some(cmd => cmd[0] === 'pnpm' && cmd.includes('build')));
});
