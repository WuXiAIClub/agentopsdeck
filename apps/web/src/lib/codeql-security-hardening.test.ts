import assert from 'node:assert/strict';
import test from 'node:test';
import { validateNativeDrawioXml } from './workspace-native-drawio.js';
import { buildReverseConnectCommand } from './connector-architecture.js';
import { loadModeratorSttConfig, saveModeratorSttConfig, DEFAULT_STT_CONFIG } from './moderator-stt.js';
import { secureRandomFraction, secureRandomHex, secureRandomUuid } from './random-id.js';

test('validateNativeDrawioXml validates uncompressed draw.io XML structurally without DOMParser', () => {
  const page = (id: string) => `<diagram id="${id}" name="${id}"><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel></diagram>`;
  assert.equal(validateNativeDrawioXml(`<mxfile>${page('p1')}</mxfile>`), true);
  assert.equal(validateNativeDrawioXml(`<?xml version="1.0" encoding="UTF-8"?><mxfile>${page('p1')}${page('p2')}</mxfile>`), true);

  for (const invalid of [
    '<mxfile><diagram/></mxfile>',
    '<mxfile><diagram>compressed-data</diagram></mxfile>',
    '<mxfile><!ENTITY x "bad"></mxfile>',
    '<mxfile><diagram><mxGraphModel></diagram></mxfile>',
    '<mxfile xmlns="http://example.com"><diagram><mxGraphModel/></diagram></mxfile>',
    `<mxfile>${page('p').repeat(33)}</mxfile>`,
    `<mxfile><diagram><mxGraphModel>${'<x>'.repeat(65)}${'</x>'.repeat(65)}</mxGraphModel></diagram></mxfile>`,
  ]) {
    assert.equal(validateNativeDrawioXml(invalid), false, invalid);
  }
});

test('buildReverseConnectCommand escapes backslashes and double quotes completely', () => {
  const cmd = buildReverseConnectCommand({
    hubUrl: 'https://hub.example.com',
    environmentId: 'prod',
    environmentLabel: 'Team\\A "Main"',
    nodeLabel: 'Node\\1 "East"',
  });
  assert.ok(cmd.includes('--env-label "Team\\\\A \\"Main\\""'));
  assert.ok(cmd.includes('--label "Node\\\\1 \\"East\\""'));
});

test('saveModeratorSttConfig never persists apiKey to clear-text localStorage', () => {
  const store = new Map<string, string>();
  const original = (globalThis as { localStorage?: Storage }).localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    },
  });
  try {
    saveModeratorSttConfig('scope-test', {
      ...DEFAULT_STT_CONFIG,
      provider: 'deepgram-ws',
      apiKey: 'ephemeral-stt-secret-value',
    });
    const rawStored = [...store.values()].join('\n');
    assert.equal(rawStored.includes('ephemeral-stt-secret-value'), false);
    assert.equal(rawStored.includes('apiKey'), false);
    const loaded = loadModeratorSttConfig('scope-test');
    assert.equal(loaded.apiKey, 'ephemeral-stt-secret-value');
    assert.equal(loaded.provider, 'deepgram-ws');
  } finally {
    saveModeratorSttConfig('scope-test', { ...DEFAULT_STT_CONFIG, apiKey: '' });
    if (original) Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: original });
    else delete (globalThis as { localStorage?: Storage }).localStorage;
  }
});

test('secure random helpers generate well-formed hex, UUID, and unit-interval values', () => {
  assert.match(secureRandomHex(8), /^[0-9a-f]{16}$/);
  assert.match(secureRandomUuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const frac = secureRandomFraction();
  assert.ok(frac >= 0 && frac < 1);
});
