import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Clock3, Eye, EyeOff, RefreshCw, ShieldAlert, ShieldCheck, Sparkles, X } from 'lucide-react';
import type {
  AntigravityQuotaGuardSnapshot,
  AntigravityUsage,
  AntigravityWeeklyQuotaGuardAction,
} from '@agentopsdeck/shared';
import { ApiResponseError, useScopedApi, recoveryEpoch, recoveryScope, subscribeRecoveryScope, type HubConnection } from '../api';
import { useFederatedBinding } from '../lib/federated-scope';
import { formatQuotaResetRelative, isEmptyQuotaFraction, isLowQuotaFraction, resolveQuotaSampleGroupIndex } from '../lib/antigravity-quota';
import { useAntigravityQuotaFxEnabled } from '../lib/antigravity-quota-fx';
import { usePrefersReducedMotion } from '../lib/reduced-motion';
import { readSourceSelection, saveSourceSelection } from '../lib/source-selection';
import { readCardConfig, writeCardConfig, type SyncedCardConfig } from '../lib/card-config-sync';
import { useI18n } from '../lib/i18n';
import { ResourceAction, ResourceTitle, ResourceToolbar } from './ResourceToolbar';
import './antigravity-quota-card.css';

const AUTO_REFRESH_INTERVAL_MS = 60_000;
const QUOTA_RING_COLORS = ['#3b82f6', '#10b981', '#a855f7', '#f59e0b'] as const;
const QUOTA_RING_RADII = [42, 33, 24, 15] as const;
const QUOTA_CACHE_PREFIX = 'agentopsdeck:antigravity-quota-cache:';

type CachedQuotaEntry = {
  usage: AntigravityUsage;
  quotaGuard?: AntigravityQuotaGuardSnapshot | undefined;
};

function quotaCacheKey(scope: string, connection: string): string {
  return `${QUOTA_CACHE_PREFIX}${JSON.stringify([scope, connection || '__local__'])}`;
}

function readCachedQuota(scope: string, connection: string): CachedQuotaEntry | undefined {
  if (!scope) return undefined;
  try {
    const raw = window.localStorage.getItem(quotaCacheKey(scope, connection));
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as CachedQuotaEntry;
    if (parsed?.usage && typeof parsed.usage.sampledAt === 'number' && Array.isArray(parsed.usage.groups)) {
      return parsed;
    }
  } catch { /* ignore storage errors */ }
  return undefined;
}

function writeCachedQuota(scope: string, connection: string, entry: CachedQuotaEntry): void {
  if (!scope) return;
  try {
    window.localStorage.setItem(quotaCacheKey(scope, connection), JSON.stringify(entry));
  } catch { /* ignore quota/storage errors */ }
}

function pickDefaultConnection(connections: HubConnection[]): string {
  const enabled = connections.filter(conn => conn.status !== 'disabled');
  if (!enabled.length) return '';
  const hasAntigravity = (conn: HubConnection) => Boolean(conn.capabilities?.some(cap => cap.includes('antigravity')));
  const healthyAntigravity = enabled.find(conn => conn.status === 'enabled' && hasAntigravity(conn));
  if (healthyAntigravity) return healthyAntigravity.id;
  const anyAntigravity = enabled.find(hasAntigravity);
  if (anyAntigravity) return anyAntigravity.id;
  const healthy = enabled.find(conn => conn.status === 'enabled');
  return (healthy ?? enabled[0])!.id;
}

export default function AntigravityUsagePanel({
  scope,
  cardId = 'account',
  cardConfig,
  onCardConfigChange,
}: {
  scope: string;
  cardId?: string;
  cardConfig?: Record<string, unknown> | undefined;
  onCardConfigChange?: ((next: SyncedCardConfig) => void) | undefined;
}) {
  const api = useScopedApi();
  const fedBinding = useFederatedBinding();
  const storageScope = fedBinding ? `${scope || 'default'}@${fedBinding}` : scope;
  const { t, locale } = useI18n();
  const [fxEnabled, setFxEnabled] = useAntigravityQuotaFxEnabled();
  const reducedMotion = usePrefersReducedMotion();
  const [epoch, setEpoch] = useState(recoveryEpoch);
  const [connections, setConnections] = useState<HubConnection[]>([]);
  const [connectionsLoaded, setConnectionsLoaded] = useState(false);
  const syncedConfig = readCardConfig(storageScope, cardId, cardConfig);
  const syncedConnectorId = syncedConfig.connectorId;
  const syncedShowOther = syncedConfig.showOtherModels;
  const [selectedConnection, setSelectedConnection] = useState(() => syncedConnectorId ?? '');
  const [generation, setGeneration] = useState(0);
  const [burnChartOpen, setBurnChartOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [result, setResult] = useState<{
    generation: number;
    connection: string;
    usage: AntigravityUsage | null | undefined;
    quotaGuard?: AntigravityQuotaGuardSnapshot | undefined;
    unsupported?: boolean;
  }>();
  const [draftReserve, setDraftReserve] = useState<number>(0);
  const [draftAction, setDraftAction] = useState<AntigravityWeeklyQuotaGuardAction>('queue');
  const [guardDirty, setGuardDirty] = useState(false);
  const [savingGuard, setSavingGuard] = useState(false);
  const [guardError, setGuardError] = useState(false);
  const [guardSettingsOpen, setGuardSettingsOpen] = useState(false);
  const [motionTipOpen, setMotionTipOpen] = useState(false);
  const showOtherKey = `aod.antigravity-quota-show-other:${storageScope || 'default'}:${selectedConnection || 'local'}`;
  const [showOtherModels, setShowOtherModels] = useState<boolean>(() => {
    if (syncedShowOther !== undefined) return syncedShowOther;
    try {
      const saved = window.localStorage.getItem(showOtherKey);
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });
  useEffect(() => {
    if (syncedShowOther !== undefined) {
      setShowOtherModels(syncedShowOther);
      return;
    }
    try {
      const saved = window.localStorage.getItem(showOtherKey);
      setShowOtherModels(saved === null ? true : saved === 'true');
    } catch {
      setShowOtherModels(true);
    }
  }, [showOtherKey, syncedShowOther]);
  useEffect(() => {
    if (!syncedConnectorId || !connectionsLoaded) return;
    if (connections.some(conn => conn.id === syncedConnectorId)) {
      setSelectedConnection(syncedConnectorId);
    }
  }, [syncedConnectorId, connectionsLoaded, connections]);
  const lastGoodRef = useRef<Map<string, CachedQuotaEntry>>(new Map());
  const selectionKey = `antigravity-quota:${cardId}`;

  useEffect(() => subscribeRecoveryScope(() => {
    setEpoch(recoveryEpoch());
    setConnections([]);
    setConnectionsLoaded(false);
    setSelectedConnection('');
    lastGoodRef.current.clear();
    setResult(undefined);
    setGuardDirty(false);
    setGuardError(false);
    setGuardSettingsOpen(false);
  }), []);

  useEffect(() => {
    if (!scope || scope !== recoveryScope()) return;
    let alive = true;
    setConnectionsLoaded(false);
    void api.hubConnections().then(response => {
      if (!alive || epoch !== recoveryEpoch() || scope !== recoveryScope()) return;
      const activeConnections = response.connections.filter(conn => conn.status !== 'disabled');
      setConnections(activeConnections);
      const fromSynced = readCardConfig(storageScope, cardId, cardConfig).connectorId;
      const saved = readSourceSelection(storageScope, selectionKey);
      if (fromSynced && activeConnections.some(conn => conn.id === fromSynced)) {
        setSelectedConnection(fromSynced);
      } else if (saved?.connection && activeConnections.some(conn => conn.id === saved.connection)) {
        setSelectedConnection(saved.connection);
      } else {
        setSelectedConnection(pickDefaultConnection(activeConnections));
      }
      setConnectionsLoaded(true);
    }).catch(() => {
      if (!alive || epoch !== recoveryEpoch() || scope !== recoveryScope()) return;
      setConnections([]);
      setSelectedConnection('');
      setConnectionsLoaded(true);
    });
    return () => { alive = false; };
  }, [scope, storageScope, epoch, selectionKey, api]);

  useEffect(() => {
    if (!scope || scope !== recoveryScope()) return;
    const interval = window.setInterval(() => {
      setNow(Date.now());
      if (document.visibilityState === 'visible') setGeneration(value => value + 1);
    }, AUTO_REFRESH_INTERVAL_MS);
    const onVisibility = () => {
      setNow(Date.now());
      if (document.visibilityState === 'visible') setGeneration(value => value + 1);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [scope]);

  useEffect(() => {
    if (!scope || scope !== recoveryScope() || !connectionsLoaded) return;
    const controller = new AbortController();
    const targetConnection = selectedConnection;
    const cacheId = quotaCacheKey(storageScope, targetConnection);
    const getCached = () => {
      const mem = lastGoodRef.current.get(cacheId);
      if (mem) return mem;
      const disk = readCachedQuota(storageScope, targetConnection);
      if (disk) lastGoodRef.current.set(cacheId, disk);
      return disk;
    };
    const update = (
      usage?: AntigravityUsage | null,
      quotaGuard?: AntigravityQuotaGuardSnapshot,
      unsupported = false,
    ) => {
      if (!controller.signal.aborted && epoch === recoveryEpoch() && scope === recoveryScope()) {
        setResult({ generation, connection: targetConnection, usage, quotaGuard, unsupported });
        if (quotaGuard && !guardDirty) {
          setDraftReserve(quotaGuard.policy.reservePercent);
          setDraftAction(quotaGuard.policy.action);
        }
      }
    };
    const request = targetConnection
      ? api.connectionAntigravityUsage(targetConnection, controller.signal)
      : api.antigravityUsage(controller.signal);
    void request.then(
      response => {
        if (response.usage) {
          const entry: CachedQuotaEntry = { usage: response.usage, quotaGuard: response.quotaGuard };
          lastGoodRef.current.set(cacheId, entry);
          writeCachedQuota(storageScope, targetConnection, entry);
        }
        update(response.usage, response.quotaGuard);
      },
      error => {
        // Keep displaying the last successful quota until the next refresh succeeds.
        const cached = getCached();
        if (cached) {
          update(cached.usage, cached.quotaGuard, false);
          return;
        }
        if (targetConnection && error instanceof ApiResponseError && error.status === 404) {
          update(undefined, undefined, true);
          return;
        }
        update();
      },
    );
    return () => controller.abort();
  }, [scope, storageScope, epoch, connectionsLoaded, selectedConnection, generation, guardDirty, api]);

  if (!scope || scope !== recoveryScope()) return null;
  const activeConnObj = connections.find(conn => conn.id === selectedConnection);
  const activeCacheId = quotaCacheKey(storageScope, selectedConnection);
  const cachedFallback = lastGoodRef.current.get(activeCacheId) ?? readCachedQuota(storageScope, selectedConnection);
  const busy = !connectionsLoaded || result?.generation !== generation || result?.connection !== selectedConnection;
  const currentResult = result?.connection === selectedConnection ? result : undefined;
  const usage = currentResult?.usage !== undefined ? currentResult.usage : cachedFallback?.usage;
  const quotaGuard = currentResult?.quotaGuard ?? cachedFallback?.quotaGuard;
  const unsupported = currentResult?.unsupported === true && usage === undefined;
  const policyChanged = Boolean(
    quotaGuard
    && (draftReserve !== quotaGuard.policy.reservePercent || draftAction !== quotaGuard.policy.action),
  );
  const saveQuotaGuard = async () => {
    if (savingGuard || scope !== recoveryScope()) return;
    setSavingGuard(true);
    setGuardError(false);
    const policy = {
      reservePercent: Math.max(0, Math.min(100, Math.round(draftReserve))),
      action: draftAction,
    };
    try {
      const response = selectedConnection
        ? await api.updateConnectionAntigravityQuotaGuard(selectedConnection, policy)
        : await api.updateAntigravityQuotaGuard(policy);
      if (scope !== recoveryScope()) return;
      setResult(current => current ? { ...current, quotaGuard: response.quotaGuard } : current);
      setDraftReserve(response.quotaGuard.policy.reservePercent);
      setDraftAction(response.quotaGuard.policy.action);
      setGuardDirty(false);
    } catch {
      if (scope === recoveryScope()) setGuardError(true);
    } finally {
      if (scope === recoveryScope()) setSavingGuard(false);
    }
  };
  const handleSelectConnection = (nextId: string) => {
    if (nextId === selectedConnection) return;
    setSelectedConnection(nextId);
    setGuardDirty(false);
    setGuardError(false);
    setGuardSettingsOpen(false);
    if (scope === recoveryScope()) {
      saveSourceSelection(storageScope, selectionKey, { connection: nextId, source: 'antigravity-quota' });
      writeCardConfig(storageScope, cardId, { connectorId: nextId, showOtherModels }, syncedConfig, onCardConfigChange);
    }
  };
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const visibleGroups = usage ? (showOtherModels ? usage.groups : usage.groups.filter(g => /gemini/i.test(g.name))) : [];
  const sampleGroupIndex = visibleGroups.length ? resolveQuotaSampleGroupIndex(visibleGroups) : -1;
  const sampledAt = usage ? <div className="antigravity-quota-sample" role="status"><Clock3 size={13} aria-hidden="true" /><span>{t('Quota checked at')} · <time dateTime={new Date(usage.sampledAt).toISOString()}>{new Date(usage.sampledAt).toLocaleString(locale)}</time></span></div> : null;
  const guardStatusLabel = quotaGuard
    ? quotaGuard.status.active
      ? t('Reserve active · Paused')
      : quotaGuard.policy.reservePercent > 0
        ? t('Armed ({percent}%)', { percent: quotaGuard.policy.reservePercent })
        : t('Off')
    : undefined;
  const cardTitle = connections.length > 1 && activeConnObj
    ? `${t('Antigravity account quota')} · ${activeConnObj.label}`
    : t('Antigravity account quota');
  const reducedMotionNotice = t('System "Reduce motion" (prefers-reduced-motion) is on, so quota flow particles and dial pulse are paused. Re-enable OS animations (see Browser settings → Session completion attention) and refresh.');
  const toggleOtherModels = () => {
    const next = !showOtherModels;
    setShowOtherModels(next);
    try { window.localStorage.setItem(showOtherKey, String(next)); } catch { /* ignore */ }
    writeCardConfig(storageScope, cardId, { ...(selectedConnection ? { connectorId: selectedConnection } : {}), showOtherModels: next }, syncedConfig, onCardConfigChange);
  };
  const compactBuckets = visibleGroups.flatMap(group => {
    const groupLabel = group.name === 'Gemini Models' ? t('Gemini Models') : group.name === 'Claude and GPT models' ? t('Claude and GPT models') : group.name;
    return group.windows.map(bucket => ({
      id: `${group.name}:${bucket.id}`,
      groupLabel,
      window: bucket.window,
      windowLabel: bucket.window === '5h' ? t('5-hour quota') : bucket.window === 'weekly' ? t('Weekly quota') : bucket.window,
      remainingFraction: bucket.remainingFraction,
      low: isLowQuotaFraction(bucket.remainingFraction),
      empty: isEmptyQuotaFraction(bucket.remainingFraction),
    }));
  }).slice(0, 4);
  const center5h = compactBuckets.find(b => b.window === '5h');
  const centerWeekly = compactBuckets.find(b => b.window === 'weekly');
  return <section className="antigravity-quota-card" aria-label={cardTitle} aria-busy={busy} data-connector-id={selectedConnection || undefined}>
    <ResourceTitle>{cardTitle}</ResourceTitle>
    <ResourceToolbar>
      {connections.length > 0 ? (
        <select
          name="antigravity-connector-select"
          className="antigravity-quota-connector-select"
          aria-label={t('Connector')}
          data-antigravity-connector-select
          value={selectedConnection}
          onChange={event => handleSelectConnection(event.target.value)}
        >
          {connections.map(conn => (
            <option key={conn.id} value={conn.id}>
              {conn.label}{conn.status !== 'enabled' ? ` (${conn.status})` : ''}
            </option>
          ))}
        </select>
      ) : null}
      {fxEnabled && reducedMotion ? (
        <span
          className="antigravity-quota-motion-alert-wrap"
          onMouseEnter={() => setMotionTipOpen(true)}
          onMouseLeave={() => setMotionTipOpen(false)}
          onFocus={() => setMotionTipOpen(true)}
          onBlur={() => setMotionTipOpen(false)}
        >
          <button
            type="button"
            className="antigravity-quota-motion-alert"
            aria-label={reducedMotionNotice}
            title={reducedMotionNotice}
            data-antigravity-motion-alert
            onClick={() => setMotionTipOpen(open => !open)}
          >
            <AlertCircle size={14} aria-hidden="true" />
          </button>
          {motionTipOpen ? (
            <span className="antigravity-quota-motion-tooltip" role="tooltip">
              {reducedMotionNotice}
            </span>
          ) : null}
        </span>
      ) : null}
      {quotaGuard ? (
        <ResourceAction
          label={`${t('Weekly quota reserve')} · ${guardStatusLabel}`}
          aria-expanded={guardSettingsOpen}
          aria-pressed={guardSettingsOpen}
          data-antigravity-quota-guard-trigger
          data-guard-active={quotaGuard.status.active ? 'true' : undefined}
          data-guard-armed={quotaGuard.policy.reservePercent > 0 ? 'true' : undefined}
          onClick={() => setGuardSettingsOpen(open => !open)}
        >
          {quotaGuard.status.active
            ? <ShieldAlert size={14} className="antigravity-quota-guard-icon-active" />
            : <ShieldCheck size={14} className={quotaGuard.policy.reservePercent > 0 ? 'antigravity-quota-guard-icon-armed' : 'antigravity-quota-guard-icon-off'} />}
        </ResourceAction>
      ) : null}
      <ResourceAction
        label={t(fxEnabled ? (reducedMotion ? 'Quota flow animation: Paused (system reduced motion is on)' : 'Quota flow animation: On') : 'Quota flow animation: Off')}
        aria-pressed={fxEnabled}
        data-reduced-motion={fxEnabled && reducedMotion ? 'true' : undefined}
        onClick={() => setFxEnabled(!fxEnabled)}
      >
        <Sparkles size={14} className={fxEnabled ? (reducedMotion ? 'antigravity-quota-fx-paused' : 'antigravity-quota-fx-on') : 'antigravity-quota-fx-off'} />
      </ResourceAction>
      <ResourceAction
        label={t(showOtherModels ? 'Hide Claude/GPT' : 'Show Claude/GPT')}
        aria-pressed={!showOtherModels}
        onClick={toggleOtherModels}
      >
        {showOtherModels ? <Eye size={15} /> : <EyeOff size={15} />}
      </ResourceAction>
      <ResourceAction label={t('Refresh')} disabled={busy} onClick={() => setGeneration(value => value + 1)}><RefreshCw size={15} className={busy ? 'antigravity-quota-refreshing' : undefined} /></ResourceAction>
    </ResourceToolbar>
    <div className="antigravity-quota-body" data-single-group={visibleGroups.length <= 1 ? 'true' : undefined}>
      {busy && usage === undefined && <p role="status">{t('Loading…')}</p>}
      {!busy && unsupported && <p role="alert">{t('This connector does not report Antigravity quota yet. Update the connector to enable it.')}</p>}
      {!busy && !unsupported && usage === undefined && <p role="alert">{t('Antigravity quota unavailable. Try refreshing.')}</p>}
      {usage === null && <p>{activeConnObj ? t('Antigravity is not configured on this connector.') : t('Antigravity is not configured on this server.')}</p>}
      {usage && <>
        {quotaGuard && quotaGuard.status.active && !guardSettingsOpen && (
          <button
            type="button"
            className="antigravity-quota-guard-alert-strip"
            data-antigravity-quota-guard-strip
            onClick={() => setGuardSettingsOpen(true)}
          >
            <ShieldAlert size={14} aria-hidden="true" />
            <span>
              {quotaGuard.status.resumeAt
                ? t('Weekly reserve triggered ({remaining}% remaining). Auto-resumes at {time}.', {
                  remaining: quotaGuard.status.remainingPercent ?? 0,
                  time: new Date(quotaGuard.status.resumeAt).toLocaleString(locale),
                })
                : t('Reserve active · Paused')}
            </span>
          </button>
        )}
        {quotaGuard && guardSettingsOpen && (
          <div
            className="antigravity-quota-guard"
            data-antigravity-quota-guard
            data-guard-active={quotaGuard.status.active || undefined}
          >
            <div className="antigravity-quota-guard-head">
              <strong>
                {quotaGuard.status.active
                  ? <ShieldAlert size={14} aria-hidden="true" />
                  : <ShieldCheck size={14} aria-hidden="true" />}
                <span>{t('Weekly quota reserve')}</span>
              </strong>
              <div className="antigravity-quota-guard-head-actions">
                <span className="antigravity-quota-guard-badge" data-active={quotaGuard.status.active || undefined}>
                  {guardStatusLabel}
                </span>
                <button
                  type="button"
                  className="antigravity-quota-guard-close"
                  aria-label={t('Close')}
                  onClick={() => setGuardSettingsOpen(false)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
            <p className="antigravity-quota-guard-desc">
              {t('When weekly reset is more than 24h away and remaining quota reaches the reserve threshold, pause tasks and queue or reject new inputs.')}
            </p>
            <div className="antigravity-quota-guard-controls">
              <label className="antigravity-quota-guard-field">
                <span>{t('Reserve weekly quota')}</span>
                <div className="antigravity-quota-guard-slider-row">
                  <input
                    name="antigravity-weekly-reserve-range"
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    aria-label={t('Reserve weekly quota')}
                    value={draftReserve}
                    disabled={savingGuard}
                    onChange={event => {
                      setDraftReserve(Number(event.target.value));
                      setGuardDirty(true);
                    }}
                  />
                  <input
                    name="antigravity-weekly-reserve-number"
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    aria-label={t('Reserve weekly quota percentage')}
                    value={draftReserve}
                    disabled={savingGuard}
                    onChange={event => {
                      const next = Number(event.target.value);
                      if (Number.isFinite(next)) {
                        setDraftReserve(Math.max(0, Math.min(100, Math.round(next))));
                        setGuardDirty(true);
                      }
                    }}
                  />
                  <span>%</span>
                </div>
              </label>
              <label className="antigravity-quota-guard-field">
                <span>{t('When reserve reached')}</span>
                <select
                  name="antigravity-weekly-reserve-action"
                  aria-label={t('When reserve reached')}
                  value={draftAction}
                  disabled={savingGuard}
                  onChange={event => {
                    setDraftAction(event.target.value === 'reject' ? 'reject' : 'queue');
                    setGuardDirty(true);
                  }}
                >
                  <option value="queue">{t('Pause tasks and queue new inputs')}</option>
                  <option value="reject">{t('Pause tasks and reject new inputs')}</option>
                </select>
              </label>
              <button
                type="button"
                className="antigravity-quota-guard-save"
                disabled={savingGuard || !policyChanged}
                onClick={() => void saveQuotaGuard()}
              >
                {t(savingGuard ? 'Saving…' : 'Save')}
              </button>
            </div>
            {quotaGuard.status.active && quotaGuard.status.resumeAt ? (
              <p className="antigravity-quota-guard-status" role="status">
                {t('Weekly reserve triggered ({remaining}% remaining). Auto-resumes at {time}.', {
                  remaining: quotaGuard.status.remainingPercent ?? 0,
                  time: new Date(quotaGuard.status.resumeAt).toLocaleString(locale),
                })}
              </p>
            ) : null}
            {guardError ? (
              <p className="antigravity-quota-guard-error" role="alert">
                {t('Failed to update weekly quota reserve policy.')}
              </p>
            ) : null}
          </div>
        )}
        {!usage.groups.length && <>
          <p>{t('Antigravity reported no quota windows.')}</p>
          {sampledAt}
        </>}
        {usage.burnSummary && (
          <div className="mb-2 space-y-1.5">
            <button
              type="button"
              onClick={() => setBurnChartOpen(open => !open)}
              className="flex w-full flex-wrap items-center justify-between gap-1.5 rounded-xl border border-slate-200/80 bg-slate-50/80 px-2.5 py-1.5 text-left text-[11px] font-semibold text-slate-700 transition hover:border-blue-300 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-200"
              data-antigravity-burn-summary={usage.burnSummary.rating}
              aria-expanded={burnChartOpen}
              title={usage.burnSummary.externalActivityDetected ? t('External account usage detected') : undefined}
            >
              <span>
                {t(
                  usage.burnSummary.rating === 'good_time' ? 'Good time · Low burn'
                    : usage.burnSummary.rating === 'fast_burn' ? 'Fast burn'
                      : usage.burnSummary.rating === 'low_quota' ? 'Low quota'
                        : usage.burnSummary.rating === 'calibrating' ? 'Calibrating burn rate'
                          : 'Normal burn',
                )}
                {usage.burnSummary.burnMultiplier !== null ? ` · ${usage.burnSummary.burnMultiplier.toFixed(2)}×` : ''}
              </span>
              {usage.burnSummary.headroomDeltaPct !== null ? (
                <span className={usage.burnSummary.headroomDeltaPct >= 0 ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}>
                  {`${usage.burnSummary.headroomDeltaPct >= 0 ? '+' : ''}${usage.burnSummary.headroomDeltaPct.toFixed(1)}%`}
                </span>
              ) : null}
            </button>
            {burnChartOpen && (
              <div className="rounded-xl border border-slate-200/75 bg-white/85 px-2.5 py-2 dark:border-slate-700 dark:bg-slate-900/60">
                <div className="mb-1 flex items-center justify-between text-[10px] font-semibold text-slate-500">
                  <span>{t('24h burn trend')}</span>
                  <span>{usage.burnSummary.calibrated ? t('Calibrated ({blocks} blocks)', { blocks: String(usage.burnSummary.activeBlockCount) }) : t('Needs 6 active blocks')}</span>
                </div>
                <div className="flex h-10 items-end gap-0.5" role="img" aria-label={t('24h burn trend')}>
                  {usage.burnSummary.hourlyBuckets.map(bucket => {
                    const ratio = bucket.avgMultiplier === null ? 0.12 : Math.min(1, Math.max(0.18, bucket.avgMultiplier / 2));
                    const color = bucket.avgMultiplier === null
                      ? 'bg-slate-200 dark:bg-slate-700'
                      : bucket.avgMultiplier <= 0.85
                        ? 'bg-emerald-500'
                        : bucket.avgMultiplier >= 1.35
                          ? 'bg-rose-500'
                          : 'bg-blue-400';
                    return (
                      <div
                        key={bucket.hour}
                        className={`flex-1 rounded-t ${color}`}
                        style={{ height: `${Math.round(ratio * 100)}%` }}
                        title={`${String(bucket.hour).padStart(2, '0')}:00 · ${bucket.avgMultiplier !== null ? `${bucket.avgMultiplier.toFixed(2)}×` : '—'}`}
                      />
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
        {compactBuckets.length > 0 && (
          <div className="antigravity-quota-compact" data-antigravity-compact-rings>
            <div className="antigravity-quota-concentric-wrap">
              <svg viewBox="0 0 100 100" className="antigravity-quota-concentric-svg" role="img" aria-label={cardTitle}>
                {compactBuckets.map((bucket, idx) => {
                  const r = QUOTA_RING_RADII[idx] ?? 15;
                  const color = QUOTA_RING_COLORS[idx % QUOTA_RING_COLORS.length];
                  const label = `${bucket.groupLabel} · ${bucket.windowLabel}: ${percent.format(bucket.remainingFraction)}`;
                  return (
                    <g key={bucket.id}>
                      <title>{label}</title>
                      <circle cx="50" cy="50" r={r} className="antigravity-quota-concentric-track" stroke={color} />
                      <circle
                        cx="50"
                        cy="50"
                        r={r}
                        pathLength="100"
                        className="antigravity-quota-concentric-arc"
                        stroke={color}
                        strokeDasharray={`${Math.max(0, Math.min(100, bucket.remainingFraction * 100))} 100`}
                        data-empty={bucket.empty || undefined}
                        data-low={bucket.low || undefined}
                      />
                    </g>
                  );
                })}
              </svg>
              {(center5h || centerWeekly) && (
                <div className="antigravity-quota-center-readout" aria-hidden="true">
                  {center5h && (
                    <span className="antigravity-quota-center-row" data-low={center5h.low || undefined} data-empty={center5h.empty || undefined}>
                      <em>{t('5h')}</em>
                      <strong>{`${Math.round(center5h.remainingFraction * 100)}%`}</strong>
                    </span>
                  )}
                  {centerWeekly && (
                    <span className="antigravity-quota-center-row" data-low={centerWeekly.low || undefined} data-empty={centerWeekly.empty || undefined}>
                      <em>{t('W')}</em>
                      <strong>{`${Math.round(centerWeekly.remainingFraction * 100)}%`}</strong>
                    </span>
                  )}
                </div>
              )}
            </div>
            <ul className="antigravity-quota-compact-legend" role="list">
              {compactBuckets.map((bucket, idx) => {
                const color = QUOTA_RING_COLORS[idx % QUOTA_RING_COLORS.length];
                const label = `${bucket.groupLabel} · ${bucket.windowLabel}`;
                return (
                  <li key={bucket.id} title={label}>
                    <span className="antigravity-quota-compact-dot" style={{ background: color }} aria-hidden="true" />
                    <span className="antigravity-quota-compact-label">{bucket.windowLabel}</span>
                    <strong>{percent.format(bucket.remainingFraction)}</strong>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        <div className="antigravity-quota-groups">
        {visibleGroups.map((group, index) => {
          const name = group.name === 'Gemini Models' ? t('Gemini Models') : group.name === 'Claude and GPT models' ? t('Claude and GPT models') : group.name;
          return <div className="antigravity-quota-group" key={group.name} role="group" aria-label={name}>
            <div className="antigravity-quota-group-header">
              <h3>{name}</h3>
              {index === sampleGroupIndex && sampledAt}
            </div>
            <ul role="list">{group.windows.map(bucket => {
              const windowLabel = bucket.window === '5h' ? t('5-hour quota') : bucket.window === 'weekly' ? t('Weekly quota') : bucket.window;
              const remaining = percent.format(bucket.remainingFraction);
              const low = isLowQuotaFraction(bucket.remainingFraction);
              const empty = isEmptyQuotaFraction(bucket.remainingFraction);
              return <li key={bucket.id} data-low={low || undefined}>
                <div className="antigravity-quota-dial" aria-hidden="true">
                  <svg viewBox="0 0 72 72" focusable="false">
                    <circle cx="36" cy="36" r="31" />
                    <circle className="antigravity-quota-arc" cx="36" cy="36" r="31" pathLength="100" strokeDasharray={`${bucket.remainingFraction * 100} 100`} data-empty={empty || undefined} />
                  </svg>
                  <strong>{remaining}</strong>
                </div>
                <div className="antigravity-quota-reading">
                  <strong>{windowLabel}</strong>
                  <small>
                    {bucket.resetAt === null ? t('Quota reset time unavailable') : (() => {
                      const resetDate = new Date(bucket.resetAt);
                      const exactTime = resetDate.toLocaleString(locale);
                      const relative = formatQuotaResetRelative(bucket.resetAt, Math.max(now, usage.sampledAt), t as (key: string, params?: Record<string, string | number>) => string);
                      return <>{t('Resets')} · <time dateTime={resetDate.toISOString()} title={exactTime}>{relative}</time><span className="antigravity-quota-reset-exact"> ({exactTime})</span></>;
                    })()}
                  </small>
                </div>
                <progress className="antigravity-quota-progress" aria-label={`${name} · ${windowLabel} · ${t('Quota remaining')}`} aria-valuetext={t('Remaining: {percent}', { percent: remaining })} max={1} value={bucket.remainingFraction} data-low={low || undefined} />
              </li>;
            })}</ul>
          </div>;
        })}
        </div>
      </>}
    </div>
  </section>;
}
