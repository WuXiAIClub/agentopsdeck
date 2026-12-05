/** Hub-private session tips; deliberately independent of Agent message limits. */
export const NOTEBOOK_MAX_CHARS = 50_000;
/** Cold text is separately fetched and never part of normal card projection. */
export const NOTEBOOK_ARCHIVE_MAX_CHARS = 100_000;
// JSON may escape each UTF-16 code unit as six ASCII bytes; include identity overhead.
export const NOTEBOOK_BODY_MAX_BYTES = NOTEBOOK_ARCHIVE_MAX_CHARS * 6 + 64 * 1024;
export type SessionNotebookDocument = { resourceId: string; text: string; revision: number; updatedAt: number | null };

export const NOTEBOOK_FOLDER_MAX_CHARS = 80;
export const NOTEBOOK_TAG_MAX_CHARS = 32;
export const NOTEBOOK_MAX_TAGS = 12;

export type HubNotebookLayout = {
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  opacity: number;
  hidden: boolean;
  collapsed: boolean;
  folder?: string;
  tags?: string[];
};

export const DEFAULT_HUB_NOTEBOOK_LAYOUT: HubNotebookLayout = { title: '', x: 64, y: 64, width: 372, height: 390, color: '#fff7cc', opacity: .94, hidden: true, collapsed: false };

const ALLOWED_LAYOUT_KEYS = new Set(['title', 'x', 'y', 'width', 'height', 'color', 'opacity', 'hidden', 'collapsed', 'folder', 'tags']);

export function normalizeNotebookFolder(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ').slice(0, NOTEBOOK_FOLDER_MAX_CHARS);
}

export function normalizeNotebookTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, NOTEBOOK_TAG_MAX_CHARS);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(cleaned);
    if (normalized.length >= NOTEBOOK_MAX_TAGS) break;
  }
  return normalized;
}

export function validHubNotebookLayout(value: unknown): value is HubNotebookLayout {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (keys.length < 9 || keys.length > 11 || keys.some(key => !ALLOWED_LAYOUT_KEYS.has(key))) return false;
  if (v.folder !== undefined && (typeof v.folder !== 'string' || v.folder.length > NOTEBOOK_FOLDER_MAX_CHARS)) return false;
  if (v.tags !== undefined) {
    if (!Array.isArray(v.tags) || v.tags.length > NOTEBOOK_MAX_TAGS) return false;
    if (v.tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > NOTEBOOK_TAG_MAX_CHARS)) return false;
  }
  return typeof v.title === 'string' && v.title.length <= 120
    && typeof v.color === 'string' && /^#[a-fA-F0-9]{6}$/.test(v.color)
    && typeof v.hidden === 'boolean' && typeof v.collapsed === 'boolean'
    && typeof v.opacity === 'number' && Number.isFinite(v.opacity) && v.opacity >= .35 && v.opacity <= 1
    && ['x', 'y'].every(key => typeof v[key] === 'number' && Number.isFinite(v[key]) && Math.abs(v[key] as number) <= 100_000)
    && typeof v.width === 'number' && Number.isFinite(v.width) && v.width >= 208 && v.width <= 1600
    && typeof v.height === 'number' && Number.isFinite(v.height) && v.height >= 160 && v.height <= 1600;
}
