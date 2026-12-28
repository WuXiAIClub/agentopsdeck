import { useEffect, useState } from 'react';
import { CalendarClock, Loader2 } from 'lucide-react';
import {
  DEFAULT_AOD_AUTO_UPDATE_SCHEDULE,
  type AodAutoUpdateSchedulePolicy,
  type AodAutoUpdateScheduleStatus,
  type AodReleaseChannel,
} from '@agentopsdeck/shared';
import { useI18n } from '../lib/i18n';
import { Button } from './ui/button';

export function AutoUpdateScheduleControl({
  schedule,
  disabled = false,
  fieldPrefix,
  onSave,
}: {
  schedule?: AodAutoUpdateScheduleStatus | undefined;
  disabled?: boolean;
  fieldPrefix: string;
  onSave: (policy: AodAutoUpdateSchedulePolicy) => Promise<void>;
}) {
  const { t } = useI18n();
  const current = schedule?.policy ?? DEFAULT_AOD_AUTO_UPDATE_SCHEDULE;
  const [enabled, setEnabled] = useState(current.enabled);
  const [channel, setChannel] = useState<AodReleaseChannel>(current.channel);
  const [checkIntervalHours, setCheckIntervalHours] = useState(current.checkIntervalHours);
  const [autoApplyWhenIdle, setAutoApplyWhenIdle] = useState(current.autoApplyWhenIdle);
  const [idleMinMinutes, setIdleMinMinutes] = useState(current.idleMinMinutes);
  const [saving, setSaving] = useState(false);
  const [savedOk, setSavedOk] = useState(false);
  const [saveError, setSaveError] = useState<string>();

  useEffect(() => {
    setEnabled(current.enabled);
    setChannel(current.channel);
    setCheckIntervalHours(current.checkIntervalHours);
    setAutoApplyWhenIdle(current.autoApplyWhenIdle);
    setIdleMinMinutes(current.idleMinMinutes);
  }, [current.enabled, current.channel, current.checkIntervalHours, current.autoApplyWhenIdle, current.idleMinMinutes]);

  const dirty =
    enabled !== current.enabled
    || channel !== current.channel
    || checkIntervalHours !== current.checkIntervalHours
    || autoApplyWhenIdle !== current.autoApplyWhenIdle
    || idleMinMinutes !== current.idleMinMinutes;

  const handleSave = async () => {
    if (saving || disabled) return;
    setSaving(true);
    setSaveError(undefined);
    setSavedOk(false);
    try {
      await onSave({
        enabled,
        channel,
        checkIntervalHours,
        autoApplyWhenIdle,
        idleMinMinutes,
      });
      setSavedOk(true);
      window.setTimeout(() => setSavedOk(false), 2500);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t('Failed to save auto-update schedule.'));
    } finally {
      setSaving(false);
    }
  };

  const skipReasonLabel = schedule?.lastAutoApplySkippedReason === 'active_sessions'
    ? t('Waiting for active sessions to finish before auto-updating.')
    : schedule?.lastAutoApplySkippedReason === 'waiting_idle_window'
      ? t('Update queued; waiting for idle window to complete.')
      : schedule?.lastAutoApplySkippedReason === 'working_tree_dirty'
        ? t('Auto-update paused: repository working tree has uncommitted changes.')
        : undefined;

  return (
    <div className="mt-3 rounded-xl border border-slate-200/80 bg-slate-50/75 p-3 text-xs dark:border-slate-700/75 dark:bg-slate-900/60" data-auto-update-schedule>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="inline-flex cursor-pointer items-center gap-2 font-bold text-slate-800 dark:text-slate-100">
          <input
            type="checkbox"
            name={`${fieldPrefix}-auto-update-enabled`}
            checked={enabled}
            disabled={disabled || saving}
            onChange={(e) => setEnabled(e.currentTarget.checked)}
          />
          <CalendarClock size={14} className="text-blue-600 dark:text-blue-400" aria-hidden="true" />
          <span>{t('Scheduled idle auto-update')}</span>
        </label>
        <Button
          type="button"
          size="sm"
          variant={dirty ? 'primary' : 'secondary'}
          className="h-7 rounded-lg px-2.5 text-[0.7rem]"
          disabled={disabled || saving || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? <Loader2 size={11} className="animate-spin" /> : t('Save schedule')}
        </Button>
      </div>

      <div className="mt-2.5 grid gap-2 sm:grid-cols-3">
        <label className="grid gap-1">
          <span className="text-[0.68rem] font-semibold text-slate-500 dark:text-slate-400">{t('Update branch')}</span>
          <select
            name={`${fieldPrefix}-auto-update-channel`}
            value={channel}
            disabled={disabled || saving || !enabled}
            onChange={(e) => setChannel(e.currentTarget.value as AodReleaseChannel)}
            className="h-7 rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-900 outline-none focus:border-blue-500 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            <option value="stable">{t('Stable (main)')}</option>
            <option value="preview">{t('Preview (dev)')}</option>
          </select>
        </label>

        <label className="grid gap-1">
          <span className="text-[0.68rem] font-semibold text-slate-500 dark:text-slate-400">{t('Check frequency')}</span>
          <select
            name={`${fieldPrefix}-auto-update-interval`}
            value={String(checkIntervalHours)}
            disabled={disabled || saving || !enabled}
            onChange={(e) => setCheckIntervalHours(Number(e.currentTarget.value) || 24)}
            className="h-7 rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-900 outline-none focus:border-blue-500 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            <option value="6">{t('Every 6 hours')}</option>
            <option value="12">{t('Every 12 hours')}</option>
            <option value="24">{t('Daily (24 hours)')}</option>
            <option value="168">{t('Weekly (7 days)')}</option>
          </select>
        </label>

        <label className="grid gap-1">
          <span className="text-[0.68rem] font-semibold text-slate-500 dark:text-slate-400">{t('Idle wait before apply')}</span>
          <select
            name={`${fieldPrefix}-auto-update-idle-min`}
            value={String(idleMinMinutes)}
            disabled={disabled || saving || !enabled || !autoApplyWhenIdle}
            onChange={(e) => setIdleMinMinutes(Number(e.currentTarget.value) || 10)}
            className="h-7 rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-900 outline-none focus:border-blue-500 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            <option value="5">{t('5 minutes idle')}</option>
            <option value="10">{t('10 minutes idle')}</option>
            <option value="30">{t('30 minutes idle')}</option>
            <option value="60">{t('60 minutes idle')}</option>
          </select>
        </label>
      </div>

      <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-[0.72rem] text-slate-600 dark:text-slate-300">
        <input
          type="checkbox"
          name={`${fieldPrefix}-auto-update-apply-idle`}
          checked={autoApplyWhenIdle}
          disabled={disabled || saving || !enabled}
          onChange={(e) => setAutoApplyWhenIdle(e.currentTarget.checked)}
        />
        <span>{t('Automatically apply update when no agent runs are active')}</span>
      </label>

      {schedule?.nextScheduledCheckAt && current.enabled && (
        <p className="mt-1.5 text-[0.68rem] text-slate-500 dark:text-slate-400">
          {t('Next scheduled check: {time}', { time: new Date(schedule.nextScheduledCheckAt).toLocaleString() })}
          {schedule.lastAutoApplyAt ? ` · ${t('Last auto-update: {time}', { time: new Date(schedule.lastAutoApplyAt).toLocaleString() })}` : ''}
        </p>
      )}
      {skipReasonLabel && (
        <p className="mt-1 text-[0.68rem] font-medium text-amber-700 dark:text-amber-300">{skipReasonLabel}</p>
      )}
      {savedOk && (
        <p role="status" className="mt-1 text-[0.68rem] font-medium text-emerald-700 dark:text-emerald-300">{t('Auto-update schedule saved.')}</p>
      )}
      {saveError && (
        <p role="alert" className="mt-1 text-[0.68rem] font-medium text-red-700 dark:text-red-300">{saveError}</p>
      )}
    </div>
  );
}
