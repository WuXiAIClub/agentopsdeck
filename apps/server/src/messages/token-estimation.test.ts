import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectModelFamily,
  estimateTextTokens,
  estimateToolContextTokens,
  formatTokenDelta,
  type ChatMessage,
} from '@agentopsdeck/shared';
import { summarizeToolMessage } from './tool-summary.js';
import { DeckStore } from '../projection/deck-store.js';

test('detectModelFamily maps codex, gemini/antigravity, claude, and generic models', () => {
  assert.equal(detectModelFamily('gpt-5.3-codex'), 'codex');
  assert.equal(detectModelFamily('o3-mini'), 'codex');
  assert.equal(detectModelFamily('gemini-2.5-pro'), 'gemini');
  assert.equal(detectModelFamily('antigravity:session-1'), 'gemini');
  assert.equal(detectModelFamily('claude-sonnet-4.5'), 'claude');
  assert.equal(detectModelFamily('unknown-model'), 'generic');
  assert.equal(detectModelFamily(undefined), 'generic');
});

test('estimateTextTokens distinguishes CJK, code/JSON, and English prose with model weights', () => {
  assert.equal(estimateTextTokens(''), 0);
  const english = 'The quick brown fox jumps over the lazy dog in the afternoon sun.';
  const chinese = '这是一段用于测试中文字符在上下文窗口中占用更多令牌的示例文本。';
  const jsonCode = '{"tool":"exec_command","args":{"cmd":"rg -n token apps/server/src","exit":0}}';

  const englishCodex = estimateTextTokens(english, 'gpt-5.3-codex');
  const chineseCodex = estimateTextTokens(chinese, 'gpt-5.3-codex');
  const chineseGemini = estimateTextTokens(chinese, 'gemini-2.5-pro');
  const jsonCodex = estimateTextTokens(jsonCode, 'gpt-5.3-codex');

  assert.ok(englishCodex > 8 && englishCodex < 30, `unexpected english estimate: ${englishCodex}`);
  assert.ok(chineseCodex > englishCodex, `expected CJK (${chineseCodex}) > English (${englishCodex}) per char`);
  assert.ok(chineseGemini > chineseCodex, `expected Gemini CJK (${chineseGemini}) > Codex CJK (${chineseCodex})`);
  assert.ok(jsonCodex >= 15, `expected JSON/code estimate >= 15, got ${jsonCodex}`);
});

test('estimateTextTokens scales large payloads via bounded head/mid/tail sampling', () => {
  const smallChunk = '{"stdout":"line of log output 12345","ok":true}\n';
  const smallText = smallChunk.repeat(40);
  const largeText = smallChunk.repeat(4000);
  const smallTokens = estimateTextTokens(smallText, 'gpt-5.3-codex');
  const largeTokens = estimateTextTokens(largeText, 'gpt-5.3-codex');
  const ratio = largeTokens / smallTokens;
  assert.ok(ratio > 80 && ratio < 120, `expected ~100x scaling for 100x text, got ${ratio.toFixed(2)}x`);
});

test('estimateToolContextTokens includes call, result, and framing overhead', () => {
  const tokens = estimateToolContextTokens({
    toolName: 'exec_command',
    callText: '{"cmd":"git status"}',
    resultText: 'On branch main\nnothing to commit, working tree clean',
    model: 'gpt-5.3-codex',
  });
  const resultOnly = estimateTextTokens('On branch main\nnothing to commit, working tree clean', 'gpt-5.3-codex');
  assert.ok(tokens > resultOnly + 12, `expected framing + call overhead, got ${tokens} vs ${resultOnly}`);
});

test('formatTokenDelta formats token increments cleanly', () => {
  assert.equal(formatTokenDelta(0), undefined);
  assert.equal(formatTokenDelta(420), '+420 tok');
  assert.equal(formatTokenDelta(1_250), '+1.3k tok');
  assert.equal(formatTokenDelta(24_000), '+24k tok');
  assert.equal(formatTokenDelta(1_500_000), '+1.5M tok');
});

test('summarizeToolMessage preserves accurate full-payload toolContextTokens before truncation', () => {
  const fullOutput = 'line: ok\n'.repeat(2500);
  const toolMessage: ChatMessage = {
    id: 'tool-big',
    sessionKey: 'codex:test',
    role: 'tool',
    text: fullOutput,
    toolName: 'exec_command',
    createdAt: 1000,
  };
  const summary = summarizeToolMessage(toolMessage);
  assert.equal(summary.text.length, 1000);
  assert.equal(summary.toolDetailAvailable, true);
  assert.ok(
    typeof summary.toolContextTokens === 'number' && summary.toolContextTokens > 2500,
    `expected full-payload toolContextTokens > 2500, got ${summary.toolContextTokens}`,
  );

  const store = new DeckStore();
  store.replaceSessions([{ sessionKey: 'codex:test', agentId: 'codex', title: 'Test', status: 'idle', updatedAt: 1000 }]);
  store.replaceMessages('codex:test', [summary]);
  const session = store.getSessionsState().groups.flatMap(group => group.sessions).find(item => item.key === 'codex:test');
  assert.ok(session, 'expected session summary');
  assert.ok(
    (session.estimatedTokens ?? 0) >= summary.toolContextTokens!,
    `expected DeckStore estimatedTokens (${session.estimatedTokens}) to honor toolContextTokens (${summary.toolContextTokens})`,
  );
});
