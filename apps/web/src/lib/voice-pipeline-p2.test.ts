import test from 'node:test';
import assert from 'node:assert/strict';
import { isVoiceSilenceFrame, splitTextForTtsChunks } from './voice-pipeline-p2.js';

test('voice-pipeline-p2 chunks TTS text and detects silence frames (VOX-07..10)', () => {
  assert.equal(splitTextForTtsChunks('a'.repeat(500), 200).length, 3);
  assert.equal(isVoiceSilenceFrame(0.005), true);
  assert.equal(isVoiceSilenceFrame(0.08), false);
});
