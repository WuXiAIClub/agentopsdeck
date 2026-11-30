import { useEffect, useState } from 'react';
import { Clock3, RefreshCw, Sparkles } from 'lucide-react';
import type { AntigravityUsage } from '@agentopsdeck/shared';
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
  const [result, setResult] = useState<{ generation: number; usage: AntigravityUsage | null | undefined }>();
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
    const update = (usage?: AntigravityUsage | null) => {
      if (!controller.signal.aborted && scope === recoveryScope()) setResult({ generation, usage });
    };
    void api.antigravityUsage(controller.signal).then(response => update(response.usage), () => update());
    return () => controller.abort();
  }, [scope, generation]);
  if (!scope || scope !== recoveryScope()) return null;
  const busy = result?.generation !== generation;
  const usage = result?.usage;
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const sampleGroupIndex = usage ? resolveQuotaSampleGroupIndex(usage.groups) : -1;
  const sampledAt = usage ? <div className="antigravity-quota-sample" role="status"><Clock3 size={13} aria-hidden="true" /><span>{t('Quota checked at')} · <time dateTime={new Date(usage.sampledAt).toISOString()}>{new Date(usage.sampledAt).toLocaleString(locale)}</time></span></div> : null;
  return <section className="antigravity-quota-card" aria-label={t('Antigravity account quota')} aria-busy={busy}>
    <ResourceTitle>{t('Antigravity account quota')}</ResourceTitle>
    <ResourceToolbar>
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
