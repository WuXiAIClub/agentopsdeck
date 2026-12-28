import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

function walkTsx(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTsx(full, out);
    else if (entry.name.endsWith('.tsx') && !entry.name.endsWith('.test.tsx')) out.push(full);
  }
  return out;
}

test('all raw form controls in apps/web/src specify an id or name attribute', () => {
  const missing: string[] = [];
  for (const file of walkTsx('src')) {
    const source = readFileSync(file, 'utf8');
    const re = /<(input|select|textarea)\b([^>]*?)>/gs;
    let match: RegExpExecArray | null;
    while ((match = re.exec(source))) {
      const attrs = match[2] ?? '';
      if (!/\b(?:id|name)=/.test(attrs) && !/\{\.\.\./.test(attrs)) {
        const line = source.slice(0, match.index).split('\n').length;
        missing.push(`${file}:${line} <${match[1]}>`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('styles.css avoids non-composited infinite stroke-dashoffset, background-position, and hidden message-footer blur', () => {
  const css = readFileSync('src/styles.css', 'utf8');
  assert.doesNotMatch(css, /@keyframes\s+session-running-border\b/);
  assert.doesNotMatch(css, /@keyframes\s+session-status-breathe\b/);
  assert.doesNotMatch(css, /@keyframes\s+osBindingFlow\b/);
  assert.doesNotMatch(css, /@keyframes\s+binding-line-flow\b/);
  assert.doesNotMatch(css, /\.orch-edge-flow\s*\{[^}]*animation:/);
  assert.doesNotMatch(css, /\.session-workspace-pane\s+\[data-message-bubble\]\s*>\s*\.message-footer\s*\{[^}]*backdrop-filter:/);
});

test('LCP startup waterfall avoids artificial skeleton, 600ms unlock, and 1.28s boot splash stalls', () => {
  const messages = readFileSync('src/components/messages.tsx', 'utf8');
  const main = readFileSync('src/main.tsx', 'utf8');
  const overlay = readFileSync('src/components/WorkspaceOrchestrationOverlay.tsx', 'utf8');
  assert.doesNotMatch(messages, /setTimeout\(\(\)\s*=>\s*setShowPlain\(true\),\s*250\)/);
  assert.match(main, /function preloadWorkspaceBootChunks\(/);
  assert.doesNotMatch(main, /setTimeout\(finish,\s*600\)/);
  assert.doesNotMatch(overlay, /mutation\.observe\(host,\s*\{[^}]*subtree:\s*true/);
});
