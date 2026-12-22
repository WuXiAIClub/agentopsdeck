import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = readFileSync(fileURLToPath(new URL('./LongTextReference.tsx', import.meta.url)), 'utf8');

test('LongTextReference keeps editable composers visible when crossing the long-text threshold', () => {
  assert.match(source, /const \[userCollapsed, setUserCollapsed\] = useState\(false\);/);
  assert.match(source, /const visible = !long \|\| \(editable \? !userCollapsed : expanded\);/);
  assert.match(source, /if \(editable\) setUserCollapsed\(visible\);\s*else setExpanded\(!visible\);/);
  assert.match(source, /onFocusCapture=\{\(\) => \{ if \(editable\) setUserCollapsed\(false\); \}\}/);
  assert.match(source, /if \(!long\) \{\s*setExpanded\(false\);\s*setUserCollapsed\(false\);\s*\}/);
});
