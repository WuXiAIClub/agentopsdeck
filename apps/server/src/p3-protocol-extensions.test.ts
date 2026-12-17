import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isActionAllowedOverTunnel,
  projectAodStateToOsc7501,
  resolveUniqueOrchestrationTarget,
} from './p3-protocol-extensions.js';

test('p3-protocol-extensions enforces tunnel admin guard, OSC projection, and unique target resolution', () => {
  assert.equal(isActionAllowedOverTunnel('self_update', false), false);
  assert.equal(isActionAllowedOverTunnel('self_update', true), true);
  assert.equal(isActionAllowedOverTunnel('chat_send', false), true);
  assert.equal(projectAodStateToOsc7501('waiting_input'), 'blocked');

  const agents = [
    { id: 'mod-1', displayLabel: 'lead', role: 'moderator' },
    { id: 'w-1', displayLabel: 'worker', role: 'worker' },
    { id: 'w-2', displayLabel: 'worker', role: 'worker' },
  ];
  assert.equal(resolveUniqueOrchestrationTarget(agents, 'worker').ambiguous, true);
  assert.equal(resolveUniqueOrchestrationTarget(agents, 'w-1').target?.id, 'w-1');
  assert.equal(resolveUniqueOrchestrationTarget(agents, 'mod-1').target, undefined);
});
