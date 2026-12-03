import { useEffect, useState } from 'react';
import { Clock3, RefreshCw, ShieldAlert, ShieldCheck, Sparkles, X } from 'lucide-react';
import type {
  AntigravityQuotaGuardSnapshot,
  AntigravityUsage,
  AntigravityWeeklyQuotaGuardAction,
} from '@agentopsdeck/shared';
import { api, recoveryScope } from '../api';
import { formatQuotaResetRelative, isEmptyQuotaFraction, isLowQuotaFraction, resolveQuotaSampleGroupIndex } from '../lib/antigravity-quota';
import { useAntigravityQuotaFxEnabled } from '../lib/antigravity-quota-fx';
import { usePrefersReducedMotion } from '../lib/reduced-motion';
import { useI18n } from '../lib/i18n';
import { ResourceAction, ResourceTitle, ResourceToolbar } from './ResourceToolbar';
import './antigravity-quota-card.css';

const AUTO_REFRESH_INTERVAL_MS = 60_000;

export default function AntigravityUsagePanel({ scope }: { scope: string }) {
  const { t, locale } = useI18n();
  const [fxEnabled, setFxEnabled] = useAntigravityQuotaFxEnabled();
  const reducedMotion = usePrefersReducedMotion();
  const [generation, setGeneration] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [result, setResult] = useState<{
    generation: number;
    usage: AntigravityUsage | null | undefined;
    quotaGuard?: AntigravityQuotaGuardSnapshot | undefined;
  }>();
  const [draftReserve, setDraftReserve] = useState<number>(0);
  const [draftAction, setDraftAction] = useState<AntigravityWeeklyQuotaGuardAction>('queue');
  const [guardDirty, setGuardDirty] = useState(false);
  const [savingGuard, setSavingGuard] = useState(false);
  const [guardError, setGuardError] = useState(false);
  const [guardSettingsOpen, setGuardSettingsOpen] = useState(false);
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
    if (!scope || scope !== recoveryScope()) return;
    const controller = new AbortController();
    const update = (usage?: AntigravityUsage | null, quotaGuard?: AntigravityQuotaGuardSnapshot) => {
      if (!controller.signal.aborted && scope === recoveryScope()) {
        setResult({ generation, usage, quotaGuard });
        if (quotaGuard && !guardDirty) {
          setDraftReserve(quotaGuard.policy.reservePercent);
          setDraftAction(quotaGuard.policy.action);
        }
      }
    };
    void api.antigravityUsage(controller.signal).then(response => update(response.usage, response.quotaGuard), () => update());
    return () => controller.abort();
  }, [scope, generation, guardDirty]);
  if (!scope || scope !== recoveryScope()) return null;
  const busy = result?.generation !== generation;
  const usage = result?.usage;
  const quotaGuard = result?.quotaGuard;
  const policyChanged = Boolean(
    quotaGuard
    && (draftReserve !== quotaGuard.policy.reservePercent || draftAction !== quotaGuard.policy.action),
  );
  const saveQuotaGuard = async () => {
    if (savingGuard || scope !== recoveryScope()) return;
    setSavingGuard(true);
    setGuardError(false);
    try {
      const response = await api.updateAntigravityQuotaGuard({
        reservePercent: Math.max(0, Math.min(100, Math.round(draftReserve))),
        action: draftAction,
      });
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
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const sampleGroupIndex = usage ? resolveQuotaSampleGroupIndex(usage.groups) : -1;
  const sampledAt = usage ? <div className="antigravity-quota-sample" role="status"><Clock3 size={13} aria-hidden="true" /><span>{t('Quota checked at')} · <time dateTime={new Date(usage.sampledAt).toISOString()}>{new Date(usage.sampledAt).toLocaleString(locale)}</time></span></div> : null;
  const guardStatusLabel = quotaGuard
    ? quotaGuard.status.active
      ? t('Reserve active · Paused')
      : quotaGuard.policy.reservePercent > 0
        ? t('Armed ({percent}%)', { percent: quotaGuard.policy.reservePercent })
        : t('Off')
    : undefined;
  return <section className="antigravity-quota-card" aria-label={t('Antigravity account quota')} aria-busy={busy}>
    <ResourceTitle>{t('Antigravity account quota')}</ResourceTitle>
    <ResourceToolbar>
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
      <ResourceAction label={t('Refresh')} disabled={busy || usage === null} onClick={() => setGeneration(value => value + 1)}><RefreshCw size={15} className={busy ? 'antigravity-quota-refreshing' : undefined} /></ResourceAction>
    </ResourceToolbar>
    <div className="antigravity-quota-body">
      {fxEnabled && reducedMotion ? <p className="antigravity-quota-motion-notice" role="status">{t('System "Reduce motion" (prefers-reduced-motion) is on, so quota flow particles and dial pulse are paused. Re-enable OS animations (see Browser settings → Session completion attention) and refresh.')}</p> : null}
      {busy && usage === undefined && <p role="status">{t('Loading…')}</p>}
      {!busy && usage === undefined && <p role="alert">{t('Antigravity quota unavailable. Try refreshing.')}</p>}
      {usage === null && <p>{t('Antigravity is not configured on this server.')}</p>}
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
        {usage.groups.map((group, index) => {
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
      </>}
    </div>
  </section>;
}
