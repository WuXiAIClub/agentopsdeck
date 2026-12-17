/**
 * Voice input/output chunking, silence threshold, and TTS queue helpers
 * (VOX-07, VOX-08, VOX-09, VOX-10).
 */

export function splitTextForTtsChunks(text: string, maxChunkChars = 240): string[] {
  const cleaned = text.trim().replace(/\s+/g, ' ');
  if (!cleaned) return [];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < cleaned.length) {
    chunks.push(cleaned.slice(cursor, cursor + maxChunkChars).trim());
    cursor += maxChunkChars;
  }
  return chunks;
}

export function isVoiceSilenceFrame(rmsAmplitude: number, threshold = 0.015): boolean {
  return !Number.isFinite(rmsAmplitude) || rmsAmplitude < threshold;
}
