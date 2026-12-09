/** @deprecated Left session selector rail width/collapsed preferences are deprecated; navigationCollapsed remains active for primary navigation. */
export type SessionRailPreference = { version: 1; width?: number; collapsed?: boolean; navigationCollapsed?: boolean };
/** @deprecated Left session selector rail is deprecated and hidden in the frontend. */
export const defaultSessionRailWidth = (viewport: number) => viewport >= 1280 ? 290 : viewport >= 768 ? 201 : 190;
export const navigationRailWidth = (viewport: number, viewportHeight?: number) => {
  const compactLaptopHeight = typeof viewportHeight === 'number' && Number.isFinite(viewportHeight) && viewportHeight > 0 && viewportHeight <= 920;
  if (viewport >= 1536 && !compactLaptopHeight) return 64;
  if (viewport >= 1280 && !compactLaptopHeight) return 58;
  if (viewport >= 768) return compactLaptopHeight ? 52 : 56;
  return 52;
};
/** @deprecated Left session selector rail is deprecated and hidden in the frontend. */
export const maxSessionRailWidth = (viewport: number) => Math.max(160, Math.min(480, viewport - navigationRailWidth(viewport) - 360));
/** @deprecated Left session selector rail is deprecated and hidden in the frontend. */
export function sessionRailWidth(width: number | undefined, viewport: number) {
  return Math.round(Math.max(160, Math.min(maxSessionRailWidth(viewport), Number.isFinite(width) ? width! : defaultSessionRailWidth(viewport))));
}
export function parseSessionRailPreference(raw: string | null): SessionRailPreference {
  try {
    const value = JSON.parse(raw ?? 'null');
    if (!value || value.version !== 1) return { version: 1 };
    return { version: 1,
      ...(typeof value.width === 'number' && Number.isFinite(value.width) ? { width: Math.round(Math.max(160, Math.min(480, value.width))) } : {}),
      ...(typeof value.collapsed === 'boolean' ? { collapsed: value.collapsed } : {}),
      ...(typeof value.navigationCollapsed === 'boolean' ? { navigationCollapsed: value.navigationCollapsed } : {}) };
  } catch { return { version: 1 }; }
}
