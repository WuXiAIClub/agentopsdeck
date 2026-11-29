import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = (await readFile(new URL('./android-runtime.js', import.meta.url), 'utf8')).replace(/^import .*;\r?\n/gm, '');

async function fixture() {
  const window = new EventTarget(), document = new EventTarget(), sent = [], timers = new Map();
  let now = 0, sequence = 0, flushed = 0;
  document.hidden = false; document.visibilityState = 'visible';
  window.localStorage = { getItem: () => 'zh-CN' };
  window.AgentOpsDeckNative = { postMessage: value => sent.push(JSON.parse(value)) };
  window.fetch = async () => ({ status: 304, ok: false });
  window.__AGENTOPSDECK_RESOURCE_URL__ = value => value;
  class Anchor { click() {} }
  let seq = 0;
  const localURL = Object.assign(function (...args) { return new URL(...args); }, {
    createObjectURL: () => `blob:https://test.example/${++seq}`,
    revokeObjectURL: () => {},
  });
  await vm.runInNewContext(`(async () => { ${source}\n })()`, {
    window, document, navigator: {}, location: { protocol: 'https:', origin: 'https://test.example', href: 'https://test.example/' },
    performance: { now: () => now }, URL: localURL, Blob, Response, FileReader: class {
      readAsDataURL(blob) {
        blob.arrayBuffer().then(buf => {
          this.result = `data:${blob.type || 'application/octet-stream'};base64,${Buffer.from(buf).toString('base64')}`;
          this.onload?.();
          this.onloadend?.();
        });
      }
    }, Event, DOMException, HTMLAnchorElement: Anchor,
    publicOrigin: 'https://test.example', lanOrigins: [],
    createCacheStorage: () => ({ metrics: { reads: 0 }, receive() {}, flush() { flushed++; } }),
    installResourceRouting() {}, installVoiceRecording: () => () => {}, installLanCrypto: () => () => {},
    setTimeout: callback => { timers.set(++sequence, callback); return sequence; }, clearTimeout: id => timers.delete(id),
  });
  return { window, document, sent, timers, Anchor, URL: localURL, tick: value => { now = value; }, get flushed() { return flushed; },
    runTimers() { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } } };
}

test('startup does not request or await a native full-cache snapshot', async () => {
  const { window, sent, tick } = await fixture();
  assert.ok(window.__AGENTOPSDECK_CACHE_STORAGE__);
  assert.equal(sent.length, 0);
  tick(125); window.__AGENTOPSDECK_ANDROID_READY__();
  assert.equal(sent[0].type, 'client.ready');
  assert.equal(sent[1].metrics.moduleReadyMs, 125);
});

test('resume refresh is coalesced with real focus and suppressed in background', async () => {
  const state = await fixture();
  let focused = 0;
  state.window.addEventListener('focus', () => focused++);
  state.tick(1000); state.window.dispatchEvent(new Event('focus'));
  state.window.dispatchEvent(new Event('agentopsdeck:android-resume')); state.tick(1200); state.runTimers();
  assert.equal(focused, 1);
  state.tick(3000); state.window.dispatchEvent(new Event('agentopsdeck:android-resume')); state.runTimers();
  assert.equal(focused, 2);
  state.document.hidden = true; state.tick(5000);
  state.window.dispatchEvent(new Event('agentopsdeck:android-resume')); state.runTimers();
  assert.equal(focused, 2);
  state.window.dispatchEvent(new Event('agentopsdeck:android-pause'));
  assert.equal(state.flushed, 1);
});

test('metrics count same-origin API reads and 304 without recording URLs', async () => {
  const { window, sent } = await fixture();
  await window.fetch('/api/example'); await window.fetch('https://outside.example/api/example');
  await window.fetch('/api/example', { method: 'POST' });
  window.dispatchEvent(new Event('agentopsdeck:android-metrics'));
  assert.equal(sent.at(-1).metrics.apiReads, 1);
  assert.equal(sent.at(-1).metrics.notModified, 1);
  assert.equal(sent.at(-1).metrics.failures, 0);
  assert.equal(JSON.stringify(sent).includes('/api/example'), false);
});

test('native download helper routes same-origin API downloads and tracked blobs avoid CSP fetch', async () => {
  const { window, sent, Anchor, URL: localURL } = await fixture();
  assert.equal(window.__AGENTOPSDECK_NATIVE_DOWNLOAD__('/api/hub/v1/sessions/s/messages/m/media/' + 'a'.repeat(64), 'app.apk', 'application/octet-stream'), true);
  assert.equal(sent.at(-1).type, 'download.url');
  assert.equal(sent.at(-1).name, 'app.apk');
  assert.equal(window.__AGENTOPSDECK_NATIVE_DOWNLOAD__('https://outside.example/api/artifacts/1', 'app.apk'), false);
  assert.equal(window.__AGENTOPSDECK_NATIVE_DOWNLOAD__('/index.html', 'index.html'), false);

  let fetchCalled = false;
  window.fetch = async () => { fetchCalled = true; throw new TypeError('CSP connect-src blocked blob:'); };
  const blobUrl = localURL.createObjectURL(new Blob(['hello-apk'], { type: 'text/plain' }));
  localURL.revokeObjectURL(blobUrl);
  Anchor.prototype.click.call({ href: blobUrl, download: 'note.txt' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetchCalled, false);
  assert.equal(sent.at(-1).type, 'download.blob');
  assert.equal(sent.at(-1).name, 'note.txt');
  assert.equal(Buffer.from(sent.at(-1).base64, 'base64').toString('utf8'), 'hello-apk');
});
