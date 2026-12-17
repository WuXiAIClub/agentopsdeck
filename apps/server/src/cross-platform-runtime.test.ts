import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChildProcessOptions,
  resolveOpenClawCliCandidates,
  shutdownSignalsForPlatform,
} from './cross-platform-runtime.js';

test('cross-platform runtime helpers (XPL-04/05/06/08/10)', () => {
  const opts = buildChildProcessOptions({}, 'win32');
  assert.equal(opts.windowsHide, true);
  assert.equal(opts.env.PYTHONUTF8, '1');
  assert.ok(resolveOpenClawCliCandidates('win32').includes('openclaw.cmd'));
  assert.ok(shutdownSignalsForPlatform('win32').includes('SIGBREAK'));
  assert.ok(shutdownSignalsForPlatform('linux').includes('SIGHUP'));
});
