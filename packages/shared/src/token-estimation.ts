/**
 * Model-aware, structure-aware token estimation for text and tool payloads.
 *
 * Distinguishes:
 * - CJK / Hiragana / Katakana / Hangul ideographs
 * - JSON / code / punctuation-dense payloads
 * - English / Latin prose
 * - Model family adjustments (Codex/GPT o200k_base vs Gemini/Antigravity SentencePiece vs Claude)
 * - Tool call & tool result structural envelope overhead
 */

export type TokenEstimatorModelFamily = 'codex' | 'gemini' | 'claude' | 'generic';

export function detectModelFamily(model?: string | null): TokenEstimatorModelFamily {
  if (!model) return 'generic';
  const normalized = model.toLowerCase();
  if (/(?:^|[^a-z])(gpt|o1|o3|o4|codex)/.test(normalized)) return 'codex';
  if (/(?:gemini|antigravity|gemma|neon|hydrogen|argon|carbon|cobalt)/.test(normalized)) return 'gemini';
  if (/(?:claude|sonnet|opus|haiku)/.test(normalized)) return 'claude';
  return 'generic';
}

const CJK_CHAR_RE = /[\u2E80-\u2EFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
const SYMBOL_CHAR_RE = /[{}[\]():;,=<>+\-*/\\|"'`~!@#$%^&?]/;

export function estimateTextTokens(text: string | undefined | null, model?: string | null): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (!trimmed || trimmed === '(empty)') return 0;

  const totalLen = trimmed.length;
  const SAMPLE_BUDGET = 32_768;
  let sample = trimmed;
  let scale = 1;
  if (totalLen > SAMPLE_BUDGET) {
    const third = Math.floor(SAMPLE_BUDGET / 3);
    const midStart = Math.max(third, Math.floor((totalLen - third) / 2));
    sample =
      trimmed.slice(0, third)
      + trimmed.slice(midStart, midStart + third)
      + trimmed.slice(totalLen - third);
    scale = totalLen / sample.length;
  }

  let cjkChars = 0;
  let symbolChars = 0;
  let digitChars = 0;
  let whitespaceChars = 0;
  let otherChars = 0;

  for (let index = 0; index < sample.length; index += 1) {
    const ch = sample[index]!;
    const code = sample.charCodeAt(index);
    if (code <= 32) {
      whitespaceChars += 1;
    } else if (code >= 48 && code <= 57) {
      digitChars += 1;
    } else if (code > 127 && CJK_CHAR_RE.test(ch)) {
      cjkChars += 1;
    } else if (SYMBOL_CHAR_RE.test(ch)) {
      symbolChars += 1;
    } else {
      otherChars += 1;
    }
  }

  const family = detectModelFamily(model);
  const weights = family === 'codex'
    ? { cjk: 0.62, symbol: 0.36, digit: 0.34, ws: 0.14, other: 0.235 }
    : family === 'gemini'
      ? { cjk: 0.68, symbol: 0.38, digit: 0.42, ws: 0.16, other: 0.245 }
      : family === 'claude'
        ? { cjk: 0.72, symbol: 0.38, digit: 0.36, ws: 0.15, other: 0.25 }
        : { cjk: 0.66, symbol: 0.37, digit: 0.36, ws: 0.15, other: 0.245 };

  const estimatedSample =
    cjkChars * weights.cjk
    + symbolChars * weights.symbol
    + digitChars * weights.digit
    + whitespaceChars * weights.ws
    + otherChars * weights.other;

  return Math.max(1, Math.round(estimatedSample * scale));
}

export type ToolContextTokenEstimateInput = {
  toolName?: string | undefined;
  callText?: string | undefined;
  resultText?: string | undefined;
  model?: string | null | undefined;
};

export function estimateToolContextTokens(input: ToolContextTokenEstimateInput): number {
  const callTokens = estimateTextTokens(input.callText, input.model);
  const resultTokens = estimateTextTokens(input.resultText, input.model);
  const nameTokens = input.toolName ? Math.max(1, Math.ceil(input.toolName.length / 4)) : 0;
  const phaseCount = (callTokens > 0 ? 1 : 0) + (resultTokens > 0 ? 1 : 0);
  if (phaseCount === 0) return 0;
  const framingOverhead = phaseCount * 10 + nameTokens;
  return callTokens + resultTokens + framingOverhead;
}

export function formatTokenDelta(tokens: number | undefined | null): string | undefined {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  const rounded = Math.round(tokens);
  if (rounded >= 1_000_000) {
    const value = rounded / 1_000_000;
    return `+${value >= 10 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, '')}M tok`;
  }
  if (rounded >= 1_000) {
    const value = rounded / 1_000;
    return `+${value >= 10 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, '')}k tok`;
  }
  return `+${rounded} tok`;
}
