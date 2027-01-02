import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Download } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { rewriteFederatedApiPath, useFederatedBinding } from '../lib/federated-scope';
import { getWorkspaceSyncScope } from '../lib/workspace-sync-preference';
import { Button } from './ui/button';
import { Badge } from './ui/badge';

type RuntimeCliEntry = {
  runtime: 'codex' | 'ghcp' | 'agy';
  installMethod: string;
  currentVersion: string | null;
  lastCheckedAt: number | null;
  lastUpdatedAt: number | null;
  lastResult: 'ok' | 'rolled_back' | 'skipped_busy' | 'failed' | null;
  lastMessage: string | null;
  updating: boolean;
  schedule: { enabled: boolean; intervalHours: number; idleOnly: boolean };
};

const INTERVAL_OPTIONS = [6, 12, 24, 72, 168] as const;

export default function RuntimeCliUpdatesCard({ connectionId }: { connectionId: string }) {
  const { t } = useI18n();
  const binding = useFederatedBinding();
  const [items, setItems] = useState<RuntimeCliEntry[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const base = rewriteFederatedApiPath(
    `/api/hub/v1/connections/${encodeURIComponent(connectionId)}/runtime-updates`,
    binding,
  );

  const authHeaders = (json = false): Record<string, string> => {
    const scope = getWorkspaceSyncScope();
    return {
      ...(json ? { 'content-type': 'application/json' } : {}),
      ...(scope ? { 'x-agentopsdeck-recovery-scope': scope } : {}),
    };
  };

  const load = useCallback(async (signal?: AbortSignal) => {
    setError('');
    try {
      const res = await fetch(`${base}/status`, {
        credentials: 'include',
        cache: 'no-store',
        headers: authHeaders(),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        if (!signal?.aborted) setItems([]);
        return;
      }
      const data = await res.json() as { runtimes?: RuntimeCliEntry[] };
      if (!signal?.aborted) setItems(Array.isArray(data.runtimes) ? data.runtimes : []);
    } catch {
      if (!signal?.aborted) setItems([]);
    }
  }, [base]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const mutate = async (action: 'check' | 'apply' | 'schedule', runtime: RuntimeCliEntry['runtime'], extra: Record<string, unknown> = {}) => {
    setBusy(`${action}:${runtime}`);
    setError('');
    try {
      const res = await fetch(`${base}/${action}`, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: authHeaders(true),
        body: JSON.stringify({ runtime, ...extra }),
      });
      if (!res.ok) {
        setError(t('Runtime CLI update request failed.'));
        return;
      }
      await load();
    } catch {
      setError(t('Runtime CLI update request failed.'));
    } finally {
      setBusy(null);
    }
  };

  if (items === null) return null;
  if (!items.length) return null;

  return (
    <section className="rounded-xl border border-slate-200/80 bg-white/85 p-3 text-xs dark:border-slate-700/70 dark:bg-slate-900/50">
      <h4 className="text-xs font-black text-slate-900 dark:text-slate-100">{t('Agent CLI updates')}</h4>
      <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
        {t('Update codex, ghcp, and agy via official package managers when idle.')}
      </p>
      {error ? <p role="alert" className="mt-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">{error}</p> : null}
      <div className="mt-2.5 space-y-2">
        {items.map(item => (
          <div key={item.runtime} className="rounded-lg border border-slate-200/75 bg-slate-50/70 p-2.5 dark:border-slate-700/70 dark:bg-slate-800/40">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <strong className="font-mono text-slate-900 dark:text-slate-100">{item.runtime}</strong>
                <Badge variant="muted" className="px-1.5 py-0 text-[10px]">{item.installMethod}</Badge>
                {item.currentVersion ? <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300">{item.currentVersion}</span> : null}
                {item.lastResult ? (
                  <Badge
                    variant={item.lastResult === 'ok' ? 'accent' : 'muted'}
                    className={
                      item.lastResult === 'failed' || item.lastResult === 'rolled_back'
                        ? 'border-rose-300 bg-rose-50 px-1.5 py-0 text-[10px] text-rose-700'
                        : 'px-1.5 py-0 text-[10px]'
                    }
                  >
                    {item.lastResult}
                  </Badge>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="secondary" disabled={busy !== null || item.updating} onClick={() => void mutate('check', item.runtime)}>
                  <RefreshCw size={12} />
                  {t('Check')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy !== null || item.updating || item.installMethod === 'manual' || item.installMethod === 'missing'}
                  onClick={() => void mutate('apply', item.runtime)}
                >
                  <Download size={12} />
                  {t('Update')}
                </Button>
              </div>
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-300">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name={`runtime-auto-update-${item.runtime}`}
                  checked={item.schedule.enabled}
                  disabled={busy !== null}
                  onChange={e => void mutate('schedule', item.runtime, { enabled: e.target.checked, idleOnly: true })}
                />
                <span>{t('Auto-update when idle (every {hours}h)', { hours: String(item.schedule.intervalHours) })}</span>
              </label>
              <select
                aria-label={`${item.runtime} interval`}
                name={`runtime-auto-update-interval-${item.runtime}`}
                value={String(item.schedule.intervalHours)}
                disabled={busy !== null}
                onChange={e => void mutate('schedule', item.runtime, { intervalHours: Number(e.target.value), idleOnly: true })}
                className="h-6 rounded border border-slate-200 bg-white px-1.5 text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
              >
                {(INTERVAL_OPTIONS.includes(item.schedule.intervalHours as (typeof INTERVAL_OPTIONS)[number])
                  ? INTERVAL_OPTIONS
                  : [...INTERVAL_OPTIONS, item.schedule.intervalHours].sort((a, b) => a - b)
                ).map(hours => (
                  <option key={hours} value={String(hours)}>{`${hours}h`}</option>
                ))}
              </select>
            </div>
            {item.lastMessage ? <p className="mt-1 truncate text-[10px] text-slate-500">{item.lastMessage}</p> : null}
          </div>
        ))}
      </div>
    </section>
  );
}
