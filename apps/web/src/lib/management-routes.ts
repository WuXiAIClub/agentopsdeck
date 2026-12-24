export type Tab = 'dashboard' | 'sessions' | 'notebooks' | 'agents' | 'media' | 'channels' | 'gateway' | 'users' | 'settings';

export type ManagementSection = 'nodes' | 'federation' | 'access' | 'system';

export function isTab(value: unknown): value is Tab {
  return value === 'dashboard' || value === 'sessions' || value === 'notebooks' || value === 'agents' || value === 'media' || value === 'channels' || value === 'gateway' || value === 'users' || value === 'settings';
}

export function normalizeManagementSection(raw: string | undefined | null): ManagementSection {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'federation':
      return 'federation';
    case 'access':
    case 'users':
      return 'access';
    case 'system':
    case 'hub':
      return 'system';
    case 'nodes':
    case 'connectors':
    default:
      return 'nodes';
  }
}

export function readHashRoute(): { tab?: Tab; section?: string; sessionKey?: string; desktop?: boolean } {
  const raw = window.location.hash.replace(/^#\/?/, '');
  if (!raw) return {};
  if (raw === 'desktop' || raw === 'os-desktop' || raw === 'tab/desktop') {
    return { tab: 'sessions', desktop: true };
  }
  const [kind, ...rest] = raw.split('/');
  if (kind === 'session' && rest.length > 0) {
    try { return { sessionKey: decodeURIComponent(rest.join('/')) }; }
    catch { return {}; } // Root routing shows the invalid-link view.
  }
  if (kind === 'tab' && isTab(rest[0])) {
    const section = rest[1]?.trim();
    return section ? { tab: rest[0], section } : { tab: rest[0] };
  }
  if (isTab(kind)) {
    const section = rest[0]?.trim();
    return section ? { tab: kind, section } : { tab: kind };
  }
  return {};
}

export function writeHashRoute(route: { tab?: Tab; section?: string; sessionKey?: string; desktop?: boolean }) {
  const isImmersiveDesktop =
    typeof document !== 'undefined' &&
    document.documentElement?.dataset?.osDesktopImmersive === 'true';
  const targetTab = route.tab ?? 'sessions';
  const sectionSuffix = route.section ? `/${encodeURIComponent(route.section)}` : '';
  const next = route.sessionKey
    ? `#/session/${encodeURIComponent(route.sessionKey)}`
    : (route.desktop ?? (isImmersiveDesktop && targetTab === 'sessions'))
      ? '#/desktop'
      : `#/tab/${targetTab}${sectionSuffix}`;
  if (window.location.hash !== next) {
    window.history.replaceState(null, '', next);
    window.dispatchEvent(new CustomEvent('agentopsdeck:route-changed'));
  }
}
