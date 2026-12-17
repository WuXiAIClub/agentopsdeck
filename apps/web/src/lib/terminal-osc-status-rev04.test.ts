import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTerminalOsc7501, TERMINAL_OSC_STATUS_QUERY_REPLY } from './terminal-osc-status.js';

test('parseTerminalOsc7501 handles rev 0.4 query (?)', () => {
  assert.deepEqual(parseTerminalOsc7501('?'), { kind: 'query' });
  assert.ok(TERMINAL_OSC_STATUS_QUERY_REPLY.includes('states=idle,working,done,blocked,error'));
});

test('parseTerminalOsc7501 handles rev 0.4 blocked state, kind, and progress', () => {
  assert.deepEqual(
    parseTerminalOsc7501('state=blocked;kind=permission;detail=Approve shell command'),
    {
      kind: 'set',
      status: { state: 'attention', blockedKind: 'permission', detail: 'Approve shell command' },
    },
  );
  assert.deepEqual(
    parseTerminalOsc7501('state=working;progress=75;detail=Compiling'),
    {
      kind: 'set',
      status: { state: 'working', progress: 75, detail: 'Compiling' },
    },
  );
});
