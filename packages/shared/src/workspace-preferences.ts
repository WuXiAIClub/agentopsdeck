/** Cosmetic, per-Hub-user organization. Never changes Connector ownership or grants. */
export const SESSION_ICON_PRESETS = [
  'bot', 'code', 'terminal', 'bug', 'rocket', 'database', 'cpu', 'globe',
  'flask', 'book', 'wrench', 'layers', 'zap', 'shield', 'sparkles', 'star',
] as const;
export type SessionIconPreset = (typeof SESSION_ICON_PRESETS)[number];
export function validSessionIcon(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 16 || /[\u0000-\u001f\u007f\s]/.test(value)) return false;
  if (/^[a-z0-9][a-z0-9-]{0,31}$/.test(value)) return true;
  const codePoints = Array.from(value);
  return codePoints.length >= 1 && codePoints.length <= 4 && /\p{Extended_Pictographic}/u.test(value);
}
export type WorkspaceGroup = { id: string; name: string; collapsed?: boolean };
export type WorkspaceSessionStyle = { color?: string; icon?: string; groupId?: string; order?: number; tags?: string[] };
/** Labels are organization only, never a dynamic authorization policy. */
export function validSessionTags(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 8 && new Set(value).size === value.length
    && value.every(tag => typeof tag === 'string' && tag.length > 0 && tag.length <= 32
      && tag === tag.trim() && !/[\u0000-\u001f\u007f,，]/.test(tag));
}
export type WorkspacePreferences = {
  revision: number;
  ungroupedCollapsed?: boolean;
  groups: WorkspaceGroup[];
  sessions: Record<string, WorkspaceSessionStyle>;
};
