import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bindingKey, principalKey } from './foundation.js';
import type { Recipient } from './invitations.js';

type Split = number | null | { axis: 'horizontal' | 'vertical'; ratio: number; first: Split; second: Split };
type Rect = { x: number; y: number; width: number; height: number };
export const SHARED_CARD_KINDS = new Set([
  'dashboard', 'antigravity-quota', 'git-repo-status', 'session-hub',
  'orchestration-stage', 'card-stack', 'notebook-group', 'notebook',
  'taskboard', 'statuscard', 'drawing', 'native-drawio',
  'media', 'website', 'research', 'terminal', 'browser',
  'metric-card', 'report', 'moderator', 'docker', 'subagents',
  'file-browser', 'file-editor', 'image-viewer', 'git-tree', 'issue-source',
] as const);
export type SharedCardMeta = {
  kind: string;
  resourceId: string;
  target?: 'session' | 'hub';
  config?: Record<string, unknown>;
};
type Slot = { ref: string | null; floating: Rect | null; frame: Rect | null; card?: SharedCardMeta };
export type Shape = { slots: Slot[]; dock: Split };
function invalid(): never { throw Error('Invalid shared layout'); }
function object(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function unit(n: unknown) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1) invalid();
  return n;
}
function rect(value: unknown) {
  if (value === null) return null;
  const r = object(value);
  const x = unit(r.x), y = unit(r.y), width = unit(r.width), height = unit(r.height);
  if (!width || !height || x + width > 1.000001 || y + height > 1.000001) invalid();
  return { x, y, width, height };
}
function sanitizeCard(value: unknown): SharedCardMeta | undefined {
  if (value === undefined || value === null) return undefined;
  const c = object(value);
  if (typeof c.kind !== 'string' || !SHARED_CARD_KINDS.has(c.kind as never)) return undefined;
  if (typeof c.resourceId !== 'string' || !c.resourceId || c.resourceId.length > 4096 || /[\x00-\x1f]/.test(c.resourceId)) return undefined;
  const out: SharedCardMeta = { kind: c.kind, resourceId: c.resourceId };
  if (c.target === 'session' || c.target === 'hub') out.target = c.target;
  if (c.config && typeof c.config === 'object' && !Array.isArray(c.config)) {
    const encoded = JSON.stringify(c.config);
    if (Buffer.byteLength(encoded) <= 65536) out.config = JSON.parse(encoded) as Record<string, unknown>;
  }
  return out;
}

// Reconstruct from primitives on both sides. Sessions map through aliases; non-session
// cards keep their validated kind/resource metadata so receiving Hubs render them live via mTLS proxy.
export function shape(value: unknown, resolve: (ref: string) => string | null): Shape {
  const input = object(value);
  if (!Array.isArray(input.slots) || !input.slots.length || input.slots.length > 16) invalid();
  const refs = new Set<string>();
  const slots = input.slots.map(raw => {
    const slot = object(raw);
    const ref = typeof slot.ref === 'string' ? resolve(slot.ref) : null;
    if (ref && refs.has(ref)) invalid();
    if (ref) refs.add(ref);
    const floating = rect(slot.floating);
    const card = !ref ? sanitizeCard(slot.card) : undefined;
    return { ref, floating, frame: floating ? null : rect(slot.frame), ...(card ? { card } : {}) };
  });
  const pending = new Set(slots.flatMap((slot, index) => slot.floating ? [] : [index]));
  function split(raw: unknown, depth: number): Split {
    if (depth > 16) invalid();
    if (raw === null) return null;
    if (typeof raw === 'number' && pending.delete(raw)) return raw;
    const node = object(raw);
    const ratio = unit(node.ratio);
    if (!ratio || ratio === 1 || (node.axis !== 'horizontal' && node.axis !== 'vertical')) invalid();
    const first = split(node.first, depth + 1), second = split(node.second, depth + 1);
    if (first === null || second === null) invalid();
    return { axis: node.axis, ratio, first, second };
  }
  const dock = split(input.dock, 0);
  if (pending.size) invalid();
  return { slots, dock };
}

export function sanitizeLayoutName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80 || /[\p{Cc}\p{Cf}]/u.test(trimmed)) return undefined;
  return trimmed;
}

export class Layouts {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS federation_layouts (
      id TEXT PRIMARY KEY, audience TEXT NOT NULL, revision INTEGER NOT NULL, content TEXT NOT NULL, retired INTEGER NOT NULL, name TEXT)`);
    const cols = db.prepare('PRAGMA table_info(federation_layouts)').all() as Array<{ name?: string }>;
    if (!cols.some(col => col.name === 'name')) {
      db.exec('ALTER TABLE federation_layouts ADD COLUMN name TEXT');
    }
  }
  private key(peer: Recipient) { return JSON.stringify([bindingKey(peer.binding), principalKey(peer.actor)]); }
  list(peer: Recipient) {
    return this.db.prepare('SELECT id,revision,content,name FROM federation_layouts WHERE audience=? AND retired=0 ORDER BY rowid')
      .all(this.key(peer)).map(r => {
        const name = typeof r.name === 'string' && r.name ? r.name : undefined;
        return {
          id: String(r.id),
          revision: Number(r.revision),
          ...(name ? { name } : {}),
          content: JSON.parse(String(r.content)) as Shape,
        };
      });
  }
  publish(peer: Recipient, id: string, expected: number, content: Shape | null, name?: string) {
    const key = this.key(peer);
    const cleanName = sanitizeLayoutName(name);
    if (id === 'new' && expected === 0 && content) {
      if (this.list(peer).length >= 32) return;
      const next = randomUUID();
      this.db.prepare('INSERT INTO federation_layouts(id,audience,revision,content,retired,name) VALUES(?,?,1,?,0,?)')
        .run(next, key, JSON.stringify(content), cleanName ?? null);
      return { id: next, revision: 1, ...(cleanName ? { name: cleanName } : {}) };
    }
    const existing = this.db.prepare('SELECT name FROM federation_layouts WHERE id=? AND audience=? AND revision=? AND retired=0')
      .get(id, key, expected) as { name?: string | null } | undefined;
    if (!existing) return;
    const nextName = name !== undefined ? (cleanName ?? null) : (existing.name ?? null);
    if (this.db.prepare(`UPDATE federation_layouts SET revision=revision+1,content=?,retired=?,name=?
      WHERE id=? AND audience=? AND revision=? AND retired=0`)
      .run(JSON.stringify(content), content ? 0 : 1, nextName, id, key, expected).changes === 1)
      return { id, revision: expected + 1, ...(typeof nextName === 'string' && nextName ? { name: nextName } : {}) };
  }
}
