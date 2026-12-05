import { requestGovernor, type RequestGovernorSnapshot } from './request-governor.js';

export type ScreenCapacityTier = 'compact' | 'standard' | 'large' | 'ultrawide';

export type ScreenViewportMetrics = {
  viewportWidth: number;
  viewportHeight: number;
  screenWidth: number;
  screenHeight: number;
  devicePixelRatio: number;
};

export type AdaptiveSessionCacheProfile = {
  tier: ScreenCapacityTier;
  hubHealthy: boolean;
  hubBoosted: boolean;
  estimatedPaneSlots: number;
  openPaneCount: number;
  maxCachedSessions: number;
  maxTotalCacheBytes: number;
  maxEntryBytes: number;
  maxHotPreload: number;
  maxUnreadPreload: number;
  historyReadConcurrency: number;
  navigationHistoryCapacity: number;
  navigationHistoryMaxBytes: number;
  navigationHistoryTtlMs: number;
};

const BASE_MAX_CACHED_SESSIONS = 40;
const BASE_MAX_TOTAL_CACHE_BYTES = 4 * 1024 * 1024;
const BASE_MAX_ENTRY_BYTES = 1.5 * 1024 * 1024;
const MIN_FAIR_ENTRY_BYTES = 256 * 1024;

let protectedOpenPaneKeys: ReadonlySet<string> = new Set();

export function setProtectedOpenSessionKeys(keys: Iterable<string>): void {
  const next = new Set<string>();
  for (const key of keys) {
    if (typeof key === 'string' && key.trim()) next.add(key);
  }
  protectedOpenPaneKeys = next;
}

export function getProtectedOpenSessionKeys(): ReadonlySet<string> {
  return protectedOpenPaneKeys;
}

export function clearProtectedOpenSessionKeys(): void {
  protectedOpenPaneKeys = new Set();
}

export function readScreenViewportMetrics(): ScreenViewportMetrics {
  if (typeof window === 'undefined') {
    return { viewportWidth: 1280, viewportHeight: 800, screenWidth: 1280, screenHeight: 800, devicePixelRatio: 1 };
  }
  const viewportWidth = Math.max(0, Math.round(window.innerWidth || 0));
  const viewportHeight = Math.max(0, Math.round(window.innerHeight || 0));
  const screenWidth = Math.max(viewportWidth, Math.round(window.screen?.width || 0));
  const screenHeight = Math.max(viewportHeight, Math.round(window.screen?.height || 0));
  const devicePixelRatio = typeof window.devicePixelRatio === 'number' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
    ? window.devicePixelRatio
    : 1;
  return { viewportWidth, viewportHeight, screenWidth, screenHeight, devicePixelRatio };
}

export function classifyScreenCapacityTier(metrics: ScreenViewportMetrics): { tier: ScreenCapacityTier; estimatedPaneSlots: number } {
  const effectiveWidth = Math.max(metrics.viewportWidth, Math.round(metrics.screenWidth * 0.9));
  const effectiveHeight = Math.max(metrics.viewportHeight, Math.round(metrics.screenHeight * 0.85));
  const area = effectiveWidth * effectiveHeight;
  const cols = Math.max(1, Math.floor(Math.max(metrics.viewportWidth, 360) / 480));
  const rows = Math.max(1, Math.floor(Math.max(metrics.viewportHeight, 480) / 420));
  const estimatedPaneSlots = Math.max(1, Math.min(16, cols * rows));

  if (effectiveWidth < 1024 || area < 780_000) {
    return { tier: 'compact', estimatedPaneSlots: 1 };
  }
  if ((effectiveWidth >= 2560 && effectiveHeight >= 1320) || area >= 3_400_000 || estimatedPaneSlots >= 9) {
    return { tier: 'ultrawide', estimatedPaneSlots: Math.max(8, estimatedPaneSlots) };
  }
  if ((effectiveWidth >= 1840 && effectiveHeight >= 960) || area >= 1_900_000 || estimatedPaneSlots >= 6) {
    return { tier: 'large', estimatedPaneSlots: Math.max(4, estimatedPaneSlots) };
  }
  return { tier: 'standard', estimatedPaneSlots: Math.max(2, estimatedPaneSlots) };
}

export function computeAdaptiveSessionCacheProfile(input?: {
  screen?: ScreenViewportMetrics | undefined;
  governor?: RequestGovernorSnapshot | undefined;
  openPaneCount?: number | undefined;
  mobile?: boolean | undefined;
}): AdaptiveSessionCacheProfile {
  const screen = input?.screen ?? readScreenViewportMetrics();
  const gov = input?.governor ?? requestGovernor.snapshot();
  const openPaneCount = Math.max(0, Math.trunc(input?.openPaneCount ?? protectedOpenPaneKeys.size));
  const { tier: rawTier, estimatedPaneSlots } = classifyScreenCapacityTier(screen);
  const tier: ScreenCapacityTier = input?.mobile ? 'compact' : rawTier;

  const hubUnhealthy =
    gov.regime === 'throttled' ||
    gov.regime === 'conserving' ||
    !gov.allowBackgroundPreload ||
    gov.counts.error5xx > 0 ||
    gov.counts.throttled429 > 0 ||
    gov.counts.timeouts > 0 ||
    gov.avgLatencyMs > 650 ||
    gov.backendConnectorWaitMs > 500 ||
    gov.backendAppMs > 350;

  const hubHealthy = !hubUnhealthy && !gov.device.constrained;
  const hubBoosted = hubHealthy && (gov.regime === 'boosted' || (gov.device.capable && (gov.avgLatencyMs === 0 || gov.avgLatencyMs <= 320)));

  const scaleLarge = tier === 'large' && hubHealthy;
  const scaleUltrawide = tier === 'ultrawide' && hubHealthy;

  let maxCachedSessions = BASE_MAX_CACHED_SESSIONS;
  let maxTotalCacheBytes = BASE_MAX_TOTAL_CACHE_BYTES;
  if (scaleUltrawide) {
    maxCachedSessions = 96;
    maxTotalCacheBytes = 6 * 1024 * 1024;
  } else if (scaleLarge) {
    maxCachedSessions = 64;
    maxTotalCacheBytes = 5 * 1024 * 1024;
  } else if (tier === 'ultrawide' || tier === 'large') {
    maxCachedSessions = Math.max(BASE_MAX_CACHED_SESSIONS, openPaneCount * 2);
  }

  const targetConcurrentCachedPanes = Math.max(
    openPaneCount,
    tier === 'ultrawide' ? 10 : tier === 'large' ? 6 : 0,
  );
  const fairEntryBytes = targetConcurrentCachedPanes >= 4
    ? Math.floor((maxTotalCacheBytes * 0.85) / targetConcurrentCachedPanes)
    : BASE_MAX_ENTRY_BYTES;
  const maxEntryBytes = Math.min(BASE_MAX_ENTRY_BYTES, Math.max(MIN_FAIR_ENTRY_BYTES, fairEntryBytes));

  let maxHotPreload = tier === 'compact' ? 1 : 3;
  let maxUnreadPreload = tier === 'compact' ? 1 : 3;
  let historyReadConcurrency = Math.max(1, gov.effectiveConcurrency);

  if (!gov.allowBackgroundPreload || gov.regime === 'throttled' || gov.regime === 'conserving') {
    maxHotPreload = tier === 'compact' ? 1 : 0;
    maxUnreadPreload = 0;
    historyReadConcurrency = 1;
  } else if (scaleUltrawide) {
    maxHotPreload = hubBoosted ? 12 : 9;
    maxUnreadPreload = hubBoosted ? 8 : 6;
    historyReadConcurrency = Math.max(
      gov.effectiveConcurrency,
      hubBoosted ? (openPaneCount >= 6 || estimatedPaneSlots >= 8 ? 6 : 5) : 4,
    );
  } else if (scaleLarge) {
    maxHotPreload = hubBoosted ? 8 : 6;
    maxUnreadPreload = hubBoosted ? 6 : 5;
    historyReadConcurrency = Math.max(
      gov.effectiveConcurrency,
      hubBoosted ? (openPaneCount >= 4 || estimatedPaneSlots >= 6 ? 5 : 4) : 3,
    );
  } else if (tier === 'standard') {
    maxHotPreload = gov.regime === 'boosted' ? 4 : Math.min(3, Math.max(1, gov.effectiveConcurrency));
    maxUnreadPreload = gov.regime === 'boosted' ? 4 : Math.min(3, Math.max(1, gov.effectiveConcurrency));
    historyReadConcurrency = Math.max(1, gov.effectiveConcurrency);
  }

  let navigationHistoryCapacity = 16;
  let navigationHistoryMaxBytes = 8 * 1024 * 1024;
  let navigationHistoryTtlMs = 30_000;
  if (scaleUltrawide && gov.device.capable) {
    navigationHistoryCapacity = 48;
    navigationHistoryMaxBytes = 24 * 1024 * 1024;
    navigationHistoryTtlMs = 90_000;
  } else if (scaleLarge && gov.device.capable) {
    navigationHistoryCapacity = 32;
    navigationHistoryMaxBytes = 16 * 1024 * 1024;
    navigationHistoryTtlMs = 60_000;
  } else if ((tier === 'large' || tier === 'ultrawide') && !gov.device.constrained) {
    navigationHistoryCapacity = 24;
    navigationHistoryMaxBytes = 12 * 1024 * 1024;
    navigationHistoryTtlMs = 45_000;
  }

  return {
    tier,
    hubHealthy,
    hubBoosted,
    estimatedPaneSlots,
    openPaneCount,
    maxCachedSessions,
    maxTotalCacheBytes,
    maxEntryBytes,
    maxHotPreload,
    maxUnreadPreload,
    historyReadConcurrency,
    navigationHistoryCapacity,
    navigationHistoryMaxBytes,
    navigationHistoryTtlMs,
  };
}
