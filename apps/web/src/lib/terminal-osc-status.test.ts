import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TERMINAL_OSC_STATUS_CODE,
  parseTerminalOsc7501,
  terminalOscStatusLabelKey,
} from './terminal-osc-status.js';

test('OSC 7501 code constant matches protocol number', () => {
  assert.equal(TERMINAL_OSC_STATUS_CODE, 7501);
});

test('parses plain status tokens and aliases', () => {
  assert.deepEqual(parseTerminalOsc7501('working'), { kind: 'set', status: { state: 'working' } });
  assert.deepEqual(parseTerminalOsc7501('BUSY'), { kind: 'set', status: { state: 'working' } });
  assert.deepEqual(parseTerminalOsc7501('done'), { kind: 'set', status: { state: 'done' } });
  assert.deepEqual(parseTerminalOsc7501('idle'), { kind: 'set', status: { state: 'done' } });
  assert.deepEqual(parseTerminalOsc7501('needs-input'), { kind: 'set', status: { state: 'attention' } });
  assert.deepEqual(parseTerminalOsc7501('permission'), { kind: 'set', status: { state: 'attention' } });
  assert.deepEqual(parseTerminalOsc7501('failed'), { kind: 'set', status: { state: 'error' } });
});

test('parses detail messages after semicolon or colon and sanitizes control characters', () => {
  assert.deepEqual(parseTerminalOsc7501('working;Running tests\t\nnow'), {
    kind: 'set',
    status: { state: 'working', detail: 'Running tests now' },
  });
  assert.deepEqual(parseTerminalOsc7501('attention:Approve git push'), {
    kind: 'set',
    status: { state: 'attention', detail: 'Approve git push' },
  });
  const longDetail = 'a'.repeat(150);
  const parsed = parseTerminalOsc7501(`working;${longDetail}`);
  assert.equal(parsed.kind, 'set');
  assert.equal(parsed.status.detail?.length, 120);
  assert.ok(parsed.status.detail?.endsWith('…'));
});

test('parses JSON and key-value OSC 7501 payloads', () => {
  assert.deepEqual(parseTerminalOsc7501('{"status":"working","message":"Building bundle"}'), {
    kind: 'set',
    status: { state: 'working', detail: 'Building bundle' },
  });
  assert.deepEqual(parseTerminalOsc7501('state=waiting;detail=Confirm deploy'), {
    kind: 'set',
    status: { state: 'attention', detail: 'Confirm deploy' },
  });
  assert.deepEqual(parseTerminalOsc7501('{"state":"clear"}'), { kind: 'clear' });
});

test('clears on empty or reset payloads and ignores unknown payloads', () => {
  assert.deepEqual(parseTerminalOsc7501(''), { kind: 'clear' });
  assert.deepEqual(parseTerminalOsc7501('   '), { kind: 'clear' });
  assert.deepEqual(parseTerminalOsc7501('clear'), { kind: 'clear' });
  assert.deepEqual(parseTerminalOsc7501('reset'), { kind: 'clear' });
  assert.deepEqual(parseTerminalOsc7501('unknown_token'), { kind: 'ignore' });
  assert.deepEqual(parseTerminalOsc7501('{invalid-json}'), { kind: 'ignore' });
});

test('maps states to expected UI label keys', () => {
  assert.equal(terminalOscStatusLabelKey('working'), 'Working');
  assert.equal(terminalOscStatusLabelKey('done'), 'Done');
  assert.equal(terminalOscStatusLabelKey('attention'), 'Needs input');
  assert.equal(terminalOscStatusLabelKey('error'), 'Error');
});
