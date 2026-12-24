import { useEffect, useRef, useState } from 'react';
import { Activity, Cpu, HardDrive, MemoryStick, RefreshCw, ShieldAlert } from 'lucide-react';
import { validSystemMetrics, type SystemMetrics } from '@agentopsdeck/shared';
import { api, recoveryEpoch, recoveryScope } from '../api';
import { useI18n } from '../lib/i18n';

/** Mounted only on explicit expansion. Machine permission is never inferred
 * from the containing taskboard's grants. Hidden/offline views do not poll. */
export default function SystemMetricsPanel({ scope }: { scope: string }) {
  const { t, locale } = useI18n(), host = useRef<HTMLElement>(null);
  const attempts = useRef(new Map<string, number>());
  const [sources, setSources] = useState<Awaited<ReturnType<typeof api.metricSources>>['sources']>([]);
  const [selected, setSelected] = useState(''), [automatic, setAutomatic] = useState(false), [visible, setVisible] = useState(false);
  const [sample, setSample] = useState<SystemMetrics>(), [failed, setFailed] = useState(false), [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0), [clock, setClock] = useState(Date.now());
  useEffect(() => {
    const el = host.current; if (!el) return;
    const observer = new IntersectionObserver(entries => setVisible(entries.some(v => v.isIntersecting)));
    observer.observe(el); return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const abort = new AbortController(), epoch = recoveryEpoch(); let live = true;
    setSources([]); setSelected(''); setSample(undefined); setFailed(false);
    void api.metricSources(abort.signal).then(v => {
      if (live && scope === recoveryScope() && epoch === recoveryEpoch()) { setSources(v.sources); setSelected(v.sources[0] ? JSON.stringify([v.sources[0].kind, v.sources[0].key]) : ''); }
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; abort.abort(); };
  }, [scope]);
  useEffect(() => {
    setSample(undefined); setFailed(false); attempts.current.clear();
  }, [scope, selected]);
  useEffect(() => {
    setBusy(false);
    if (!selected) return;
    const source = sources.find(v => JSON.stringify([v.kind, v.key]) === selected); if (!source) return;
    const epoch = recoveryEpoch(), abort = new AbortController(); let live = true, reading = false;
    const attemptKey = JSON.stringify([scope, epoch, selected]);
    const current = () => live && scope === recoveryScope() && epoch === recoveryEpoch();
    const load = async () => {
      if (!current() || reading || document.hidden || !navigator.onLine || !visible || Date.now() - (attempts.current.get(attemptKey) ?? -Infinity) < 5000) return;
      reading = true; attempts.current.set(attemptKey, Date.now()); setBusy(true);
      try {
        const value = await api.systemMetrics(source.kind, source.key, AbortSignal.any([abort.signal, AbortSignal.timeout(5500)]));
        if (!validSystemMetrics(value) || value.source.kind !== source.kind || value.source.id !== source.id) throw Error('Metrics identity');
        if (current()) { setSample(value); setFailed(false); setClock(Date.now()); }
      } catch { if (current()) { setSample(undefined); setFailed(true); } }
      finally { reading = false; if (current()) setBusy(false); }
    };
    void load();
    const wake = () => { setClock(Date.now()); if (automatic) void load(); };
    const timer = setInterval(wake, 5000);
    document.addEventListener('visibilitychange', wake); window.addEventListener('online', wake);
    return () => { live = false; abort.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); };
  }, [scope, selected, sources, automatic, visible, refresh]);
  const bytes = (v: number | null) => v === null ? t('Unknown') : `${(v / 1024 / 1024).toLocaleString(locale, { maximumFractionDigits: 1 })} MiB`;
  const percentOf = (part: number | null, total: number | null) => {
    if (part === null || total === null || total <= 0) return null;
    return Math.max(0, Math.min(100, (part / total) * 100));
  };
  const cpuPct = sample && sample.cpu.percent !== null ? Math.max(0, Math.min(100, sample.cpu.percent)) : null;
  const memPct = sample ? percentOf(sample.memory.usedBytes, sample.memory.totalBytes) : null;
  const isStale = Boolean(sample && clock - sample.sampledAt > 15000);
  return <section ref={host} aria-label={t('Machine metrics')} className="aod-metrics-panel space-y-3.5">
    <div className="aod-metrics-toolbar flex flex-wrap items-end gap-2.5">
      <label className="aod-metrics-field flex min-w-[200px] flex-1 flex-col gap-1">
        <span className="text-[11px] font-bold uppercase tracking-[0.12em] text-slate-500 dark:text-slate-400">{t('Metrics source')}</span>
        <select
          name="systemmetricspanel-select-1"
          value={selected}
          onChange={e => setSelected(e.target.value)}
          className="aod-panel-control h-9 w-full rounded-xl border border-slate-200/90 bg-white px-3 text-xs font-semibold text-slate-800 shadow-xs outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-500/15 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
        >
          {sources.map(v => <option key={JSON.stringify([v.kind, v.key])} value={JSON.stringify([v.kind, v.key])}>{v.label} · {v.id}</option>)}
        </select>
      </label>
      <button
        type="button"
        disabled={busy || !selected}
        onClick={() => setRefresh(v => v + 1)}
        className="aod-panel-btn inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-slate-200/90 bg-slate-900 px-3.5 text-xs font-bold text-white shadow-xs transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-600 dark:bg-blue-600 dark:hover:bg-blue-500"
      >
        <RefreshCw size={13} className={busy ? 'animate-spin' : ''} />
        <span>{t('Refresh')}</span>
      </button>
    </div>

    <div className="flex flex-wrap items-center justify-between gap-2">
      <label className="aod-panel-checkbox inline-flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200/75 bg-slate-50/80 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700/70 dark:bg-slate-800/60 dark:text-slate-200">
        <input
          name="systemmetricspanel-input-2"
          type="checkbox"
          checked={automatic}
          onChange={e => setAutomatic(e.target.checked)}
          className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
        />
        <span>{t('Refresh metrics every 5 seconds while visible')}</span>
      </label>
    </div>

    <p className="aod-panel-note flex items-start gap-2 rounded-xl border border-slate-200/70 bg-slate-50/70 px-3 py-2 text-[11px] leading-relaxed text-slate-500 dark:border-slate-700/70 dark:bg-slate-800/50 dark:text-slate-400">
      <ShieldAlert size={14} className="mt-0.5 shrink-0 text-slate-400" />
      <span>{t('Machine metrics require separate permission; session access does not grant it.')}</span>
    </p>

    {failed && (
      <p role="alert" className="rounded-xl border border-rose-200/80 bg-rose-50/80 px-3 py-2 text-xs font-semibold text-rose-700 dark:border-rose-500/35 dark:bg-rose-950/40 dark:text-rose-300">
        {t('Metrics unavailable or not authorized')}
      </p>
    )}

    {sample && (
      <dl className="aod-metrics-grid grid gap-2.5">
        <div className="aod-metric-card flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/75 px-3.5 py-2.5 dark:border-slate-700/70 dark:bg-slate-800/55">
          <dt className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.1em] text-slate-500 dark:text-slate-400">
            <Activity size={13} className="text-blue-500" />
            <span>{t('Metrics scope')}</span>
          </dt>
          <dd className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
            <span className="aod-metric-pill rounded-full border border-blue-200/80 bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-blue-700 dark:border-blue-500/35 dark:bg-blue-950/50 dark:text-blue-300">
              {sample.scope}
            </span>
            <span className="text-slate-500">·</span>
            <span className="tabular-nums">{new Date(sample.sampledAt).toLocaleString(locale)}</span>
            {isStale ? (
              <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-700 dark:border-amber-500/35 dark:bg-amber-950/50 dark:text-amber-300">
                · {t('Stale')}
              </span>
            ) : null}
          </dd>
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="aod-metric-card rounded-xl border border-slate-200/80 bg-slate-50/75 p-3.5 dark:border-slate-700/70 dark:bg-slate-800/55">
            <div className="flex items-center justify-between gap-2">
              <dt className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.1em] text-slate-500 dark:text-slate-400">
                <Cpu size={13} className="text-indigo-500" />
                <span>CPU</span>
              </dt>
              <span className="text-[11px] font-bold tabular-nums text-indigo-600 dark:text-indigo-400">
                {cpuPct !== null ? `${cpuPct.toFixed(1)}%` : t('Unknown')}
              </span>
            </div>
            <dd className="mt-1.5 text-sm font-black tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
              {sample.cpu.percent === null ? t('Unknown') : `${sample.cpu.percent.toFixed(1)}%`} · {sample.cpu.cores ?? '?'} {t('CPU cores')}
            </dd>
            <div className="aod-bar-track mt-2.5 h-2 overflow-hidden rounded-full bg-slate-200/75 dark:bg-slate-700/80">
              <div
                className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-blue-500 transition-all"
                style={{ width: `${cpuPct !== null ? Math.max(cpuPct, 4) : 0}%` }}
              />
            </div>
          </div>

          <div className="aod-metric-card rounded-xl border border-slate-200/80 bg-slate-50/75 p-3.5 dark:border-slate-700/70 dark:bg-slate-800/55">
            <div className="flex items-center justify-between gap-2">
              <dt className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.1em] text-slate-500 dark:text-slate-400">
                <MemoryStick size={13} className="text-emerald-500" />
                <span>{t('Memory used / total / available')}</span>
              </dt>
              {memPct !== null ? (
                <span className="text-[11px] font-bold tabular-nums text-emerald-600 dark:text-emerald-400">{memPct.toFixed(1)}%</span>
              ) : null}
            </div>
            <dd className="mt-1.5 text-xs font-extrabold tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
              {bytes(sample.memory.usedBytes)} / {bytes(sample.memory.totalBytes)} / {bytes(sample.memory.availableBytes)}
            </dd>
            <div className="aod-bar-track mt-2.5 h-2 overflow-hidden rounded-full bg-slate-200/75 dark:bg-slate-700/80">
              <div
                className={`h-full rounded-full transition-all ${memPct !== null && memPct > 85 ? 'bg-gradient-to-r from-amber-500 to-rose-500' : 'bg-gradient-to-r from-emerald-500 to-teal-500'}`}
                style={{ width: `${memPct !== null ? Math.max(memPct, 4) : 0}%` }}
              />
            </div>
          </div>
        </div>

        {sample.volumes.map(v => {
          const usedBytes = v.totalBytes !== null && v.freeBytes !== null ? Math.max(0, v.totalBytes - v.freeBytes) : null;
          const diskPct = percentOf(usedBytes, v.totalBytes);
          return (
            <div key={v.id} className="aod-metric-card rounded-xl border border-slate-200/80 bg-slate-50/75 p-3.5 dark:border-slate-700/70 dark:bg-slate-800/55">
              <div className="flex items-center justify-between gap-2">
                <dt className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.1em] text-slate-500 dark:text-slate-400">
                  <HardDrive size={13} className="text-amber-500" />
                  <span>{v.id} · {t('Disk free / total')}</span>
                </dt>
                {diskPct !== null ? (
                  <span className="text-[11px] font-bold tabular-nums text-amber-600 dark:text-amber-400">{diskPct.toFixed(1)}%</span>
                ) : null}
              </div>
              <dd className="mt-1.5 text-xs font-extrabold tabular-nums text-slate-900 dark:text-slate-100">
                {bytes(v.freeBytes)} / {bytes(v.totalBytes)}
              </dd>
              <div className="aod-bar-track mt-2.5 h-2 overflow-hidden rounded-full bg-slate-200/75 dark:bg-slate-700/80">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-amber-500 to-orange-500 transition-all"
                  style={{ width: `${diskPct !== null ? Math.max(diskPct, 4) : 0}%` }}
                />
              </div>
            </div>
          );
        })}

        {!sample.volumes.length && (
          <div className="aod-metric-card flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-slate-200/90 bg-slate-50/50 px-3.5 py-2.5 dark:border-slate-700/70 dark:bg-slate-800/35">
            <dt className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.1em] text-slate-500 dark:text-slate-400">
              <HardDrive size={13} className="text-slate-400" />
              <span>{t('Disk free / total')}</span>
            </dt>
            <dd className="text-xs font-medium text-slate-500 dark:text-slate-400">{t('No metric volumes configured')}</dd>
          </div>
        )}
      </dl>
    )}

    <p className="text-[11px] text-slate-400">{t('Model credit is unavailable without trusted billing evidence.')}</p>
  </section>;
}
