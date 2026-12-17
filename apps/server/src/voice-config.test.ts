import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveVoiceRuntimeConfig } from './voice-messages.js';

test('resolveVoiceRuntimeConfig clamps threads/beam, selects compute type by device, and supports auto language', () => {
  const def = resolveVoiceRuntimeConfig({});
  assert.equal(def.device, 'cpu');
  assert.equal(def.computeType, 'int8');
  assert.equal(def.cpuThreads, 2);
  assert.equal(def.beamSize, 3);
  assert.equal(def.language, 'zh');
  assert.ok(def.initialPrompt.length > 0);

  const cuda = resolveVoiceRuntimeConfig({
    AOD_VOICE_DEVICE: 'cuda',
    AOD_VOICE_LANGUAGE: 'auto',
    AOD_VOICE_THREADS: '8',
    AOD_VOICE_BEAM_SIZE: '1',
    AOD_VOICE_PROMPT: '',
  });
  assert.equal(cuda.device, 'cuda');
  assert.equal(cuda.computeType, 'float16');
  assert.equal(cuda.language, '');
  assert.equal(cuda.cpuThreads, 8);
  assert.equal(cuda.beamSize, 1);
  assert.equal(cuda.initialPrompt, '');
});
