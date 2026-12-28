import { useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { Button } from './ui/button';

export type SessionQuotaBudgetControlProps = {
  budgetPercent: number;
  usedPercent: number;
  resetAt?: number | null;
  saving?: boolean;
  onSave: (budgetPercent: number) => Promise<void> | void;
};

export function SessionQuotaBudgetControl({
  budgetPercent,
  usedPercent,
  resetAt,
  saving = false,
  onSave,
}: SessionQuotaBudgetControlProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(String(budgetPercent));
  useEffect(() => {
    setDraft(String(budgetPercent));
  }, [budgetPercent]);
  const clampedPct = budgetPercent > 0 ? Math.min(100, (usedPercent / budgetPercent) * 100) : 0;
  const reached = budgetPercent > 0 && usedPercent >= budgetPercent;

  return (
    <div className="space-y-1.5 rounded-lg border border-slate-200/80 bg-slate-50/70 p-2.5 text-xs dark:border-slate-700/70 dark:bg-slate-900/50">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
          <Gauge size={13} aria-hidden="true" />
          {t('Session weekly quota cap')}
        </span>
        <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
          {budgetPercent > 0 ? `${usedPercent}% / ${budgetPercent}%` : `${usedPercent}%`}
        </span>
      </div>
      {budgetPercent > 0 && (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
          <div
            className={`h-full transition-all ${reached ? 'bg-rose-500' : clampedPct >= 80 ? 'bg-amber-500' : 'bg-blue-500'}`}
            style={{ width: `${clampedPct}%` }}
          />
        </div>
      )}
      <div className="flex items-center gap-1.5">
        <input
          type="number"
          name="session-quota-budget-percent"
          min={0}
          max={100}
          step={1}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          aria-label={t('Session weekly quota cap')}
          className="h-7 w-20 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-900 outline-none focus:border-blue-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
        />
        <span className="text-[11px] text-slate-500">%</span>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={saving}
          className="h-7 px-2.5 text-xs"
          onClick={() => {
            const parsed = Math.max(0, Math.min(100, Math.round(Number(draft) || 0)));
            setDraft(String(parsed));
            void onSave(parsed);
          }}
        >
          {t('Save')}
        </Button>
      </div>
      {reached && (
        <p className="text-[11px] text-rose-600 dark:text-rose-400">
          {t('Session budget reached; new messages will queue until reset.')}
          {resetAt ? ` (${new Date(resetAt).toLocaleString()})` : ''}
        </p>
      )}
    </div>
  );
}
