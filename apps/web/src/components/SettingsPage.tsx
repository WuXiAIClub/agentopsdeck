import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import {
  Bell,
  Download,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  Palette,
  RefreshCcw,
  Shield,
  Sliders,
  Sparkles,
  Sun,
  X,
} from 'lucide-react';
import { api, ApiResponseError, recoveryEpoch, subscribeRecoveryScope, type SafePasskey } from '../api';
import {
  notificationDeliveryMessage,
  notificationsEnabled,
  prepareNotificationWorker,
  requestDesktopNotification,
} from '../lib/desktop-notifications';
import { COLOR_MODE_CHANGE_EVENT, readWorkspaceColorMode, toggleWorkspaceColorMode, type WorkspaceColorMode } from '../lib/desktop-os-mode';
import { downloadCompletionDiagnostics } from '../lib/completion-diagnostics';
import { saveCompletionEffect, useCompletionEffect, type CompletionEffect } from '../lib/completion-preference';
import { translate, useI18n, type Locale } from '../lib/i18n';
import { pageRefreshGate } from '../lib/page-refresh';
import { passkeyError, passkeyUnavailableReason } from '../lib/passkey-ui';
import { usePrefersReducedMotion } from '../lib/reduced-motion';
import { cn } from '../lib/cn';
import { FontPreferenceControls } from './FontPreferences';
import { WorkspaceSyncSettings } from './WorkspaceSyncSettings';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { confirmAction } from './ui/confirm';

const WeixinSettings = lazy(() => import('./WeixinSettings'));
const BrowserDiagnosticsSettings = lazy(() => import('./BrowserDiagnosticsSettings'));

type SettingsSection = 'appearance' | 'behavior' | 'notifications' | 'diagnostics' | 'account';

function validatedPasskeys(result: { passkeys: SafePasskey[] }): SafePasskey[] {
  if (!result || !Array.isArray(result.passkeys) || result.passkeys.some(key => !key || typeof key.id !== 'string'
    || typeof key.label !== 'string' || !Number.isFinite(key.createdAt))) {
    throw new Error('Invalid passkey list');
  }
  return result.passkeys;
}

export function SettingsPage({
  onSignOut,
  onClose,
  variant = 'page',
  embedded = false,
}: {
  onSignOut?: () => Promise<void> | void;
  onClose?: () => void;
  variant?: 'page' | 'modal';
  embedded?: boolean;
}) {
  const { t, locale, setLocale } = useI18n();
  const completionEffect = useCompletionEffect();
  const reducedMotion = usePrefersReducedMotion();
  const [section, setSection] = useState<SettingsSection>('appearance');
  const [colorMode, setColorMode] = useState<WorkspaceColorMode>(() => readWorkspaceColorMode());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [refreshBlocked, setRefreshBlocked] = useState(false);

  const [keys, setKeys] = useState<SafePasskey[]>([]);
  const [keyAccess, setKeyAccess] = useState(false);
  const [keyLoading, setKeyLoading] = useState(false);
  const [keyLoadError, setKeyLoadError] = useState(false);
  const [keyLoadAttempt, setKeyLoadAttempt] = useState(0);
  const [keyRegistrationSaved, setKeyRegistrationSaved] = useState(false);
  const [label, setLabel] = useState('');

  const [permission, setPermission] = useState(() => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission));
  const [enabled, setEnabled] = useState(notificationsEnabled);

  const lifetime = useRef<AbortController | null>(null);
  const operation = useRef<object | null>(null);

  function invalidate() {
    lifetime.current?.abort();
    lifetime.current = null;
    operation.current = null;
  }

  function beginOperation() {
    const controller = lifetime.current;
    const epoch = recoveryEpoch();
    if (!controller || controller.signal.aborted || operation.current) return undefined;
    const token = {};
    operation.current = token;
    setBusy(true);
    setError('');
    setNotice('');
    return {
      signal: controller.signal,
      current: () => lifetime.current === controller && !controller.signal.aborted && epoch === recoveryEpoch() && operation.current === token,
      finish: () => {
        if (operation.current === token) {
          operation.current = null;
          setBusy(false);
        }
      },
    };
  }

  useEffect(() => {
    const onColorChange = (event: Event) => {
      const detail = (event as CustomEvent<{ mode?: WorkspaceColorMode }>).detail;
      setColorMode(detail?.mode === 'dark' ? 'dark' : readWorkspaceColorMode());
    };
    window.addEventListener(COLOR_MODE_CHANGE_EVENT, onColorChange);
    return () => window.removeEventListener(COLOR_MODE_CHANGE_EVENT, onColorChange);
  }, []);

  useEffect(() => {
    setKeys([]);
    setKeyAccess(false);
    setKeyLoading(true);
    setKeyLoadError(false);
    const controller = new AbortController();
    const epoch = recoveryEpoch();
    lifetime.current = controller;
    const current = () => lifetime.current === controller && !controller.signal.aborted && epoch === recoveryEpoch();
    void api.passkeys(controller.signal).then(result => {
      if (!current()) return;
      setKeys(validatedPasskeys(result));
      setKeyAccess(true);
    }).catch(err => {
      if (!current()) return;
      setKeyAccess(false);
      setKeyLoadError(!(err instanceof ApiResponseError && err.status === 403));
    }).finally(() => {
      if (current()) setKeyLoading(false);
    });
    const unsubscribe = subscribeRecoveryScope(() => {
      controller.abort();
      invalidate();
    });
    return () => {
      unsubscribe();
      controller.abort();
      if (lifetime.current === controller) invalidate();
    };
  }, [keyLoadAttempt]);

  async function changeNotifications() {
    const op = beginOperation();
    if (!op) return;
    try {
      if (!window.isSecureContext) throw new Error(t('Notifications require HTTPS (or localhost).'));
      if (typeof Notification === 'undefined') {
        throw new Error(t('Notifications are not supported in this browser. On iOS, install AgentOpsDeck on the Home Screen and open it there.'));
      }
      const next = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
      if (!op.current()) return;
      setPermission(next);
      if (next !== 'granted') {
        setEnabled(false);
        throw new Error(t('Notifications are blocked. Allow notifications in this browser’s site settings, then retry.'));
      }
      if ('serviceWorker' in navigator) {
        await prepareNotificationWorker(navigator.serviceWorker);
      }
      if (!op.current()) return;
      try {
        localStorage.setItem('agentopsdeck.notifications', 'on');
      } catch {
        /* Notification testing does not require persistent preferences. */
      }
      setEnabled(true);
      const result = await requestDesktopNotification(t('AgentOpsDeck notification test'), {
        body: t('Test notification · run results will appear here.'),
        tag: `agentopsdeck-test-${crypto.randomUUID()}`,
        silent: false,
      });
      if (!op.current()) return;
      if (result.accepted) setNotice(notificationDeliveryMessage(result, locale));
      else setError(notificationDeliveryMessage(result, locale));
    } catch (err) {
      if (op.current()) setError(err instanceof Error ? err.message : String(err));
    } finally {
      op.finish();
    }
  }

  async function addKey() {
    const op = beginOperation();
    if (!op) return;
    const deviceLabel = label.trim() || t('My device');
    let saved = false;
    try {
      const optionsJSON = await api.passkeyRegistrationOptions(op.signal);
      if (!op.current()) return;
      const credential = await startRegistration({ optionsJSON });
      if (!op.current()) return;
      await api.verifyPasskeyRegistration(credential, deviceLabel, op.signal);
      if (!op.current()) return;
      saved = true;
      setLabel('');
      setKeyRegistrationSaved(true);
      setNotice(t('Passkey saved. You can use it next time you sign in on this site.'));
      setKeys([]);
      setKeyAccess(false);
      setKeyLoading(true);
      const refreshed = await api.passkeys(op.signal);
      if (!op.current()) return;
      setKeys(validatedPasskeys(refreshed));
      setKeyAccess(true);
      setKeyLoadError(false);
    } catch (err) {
      if (!op.current()) return;
      if (saved) {
        setKeys([]);
        setKeyAccess(false);
        setKeyLoadError(!(err instanceof ApiResponseError && err.status === 403));
      } else {
        setError(passkeyError(err));
      }
    } finally {
      if (op.current()) setKeyLoading(false);
      op.finish();
    }
  }

  async function revoke(key: SafePasskey) {
    const op = beginOperation();
    if (!op) return;
    try {
      const confirmed = await confirmAction({
        title: t('Remove “{name}”?', { name: key.label }),
        description: t('Removing this passkey also ends sessions signed in with it. Keep your access key or another passkey available.'),
        confirmLabel: t('Remove passkey'),
        signal: op.signal,
      });
      if (!confirmed || !op.current()) return;
      const result = await api.revokePasskey(key.id, op.signal);
      if (!op.current()) return;
      setKeys(current => current.filter(item => item.id !== key.id));
      if (result.reauthenticate) {
        setKeyAccess(false);
        window.dispatchEvent(new CustomEvent('agentopsdeck:auth-required', { detail: { reason: 'passkey-revoked' } }));
      } else {
        setNotice(t('Passkey removed.'));
      }
    } catch (err) {
      if (op.current()) setError(passkeyError(err));
    } finally {
      op.finish();
    }
  }

  async function handleRefreshWorkspace() {
    setRefreshBlocked(false);
    if (!pageRefreshGate.ready()) {
      setRefreshBlocked(true);
      return;
    }
    const confirmed = await confirmAction({
      title: t('Refresh and release resources'),
      description: t('Reload this page to release its memory, connections and previews. Saved drafts, notebooks, layouts and sign-in are retained. Agent tasks are not restarted.'),
      confirmLabel: t('Refresh'),
    });
    if (!confirmed) return;
    if (!pageRefreshGate.ready()) {
      setRefreshBlocked(true);
      return;
    }
    window.location.reload();
  }

  const navSections: { id: SettingsSection; label: string; description: string; icon: React.ReactNode }[] = [
    { id: 'appearance', label: t('Appearance & Language'), description: t('Theme, language, and typography'), icon: <Palette size={16} /> },
    { id: 'behavior', label: t('Behavior & Sync'), description: t('Completion effects and workspace sync'), icon: <Sliders size={16} /> },
    { id: 'notifications', label: t('Notifications & Channels'), description: t('Desktop alerts and Weixin binding'), icon: <Bell size={16} /> },
    { id: 'diagnostics', label: t('Diagnostics & Updates'), description: t('Performance controls and AOD updates'), icon: <Monitor size={16} /> },
    { id: 'account', label: t('Security & Account'), description: t('Passkeys and session sign-out'), icon: <Shield size={16} /> },
  ];

  return (
    <div
      className={cn(
        'settings-page flex h-full min-h-0 flex-col gap-4',
        variant === 'modal' && 'settings-page-modal',
      )}
      aria-label={t('Settings')}
    >
      {!embedded ? (
      <Card className="settings-page-header shrink-0 overflow-hidden border-white/80 bg-white/84 p-4 shadow-sm sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[0.68rem] font-black uppercase tracking-[0.18em] text-blue-600">{t('Workspace preferences')}</p>
            <h2 className="mt-1 text-2xl font-black tracking-[-0.045em] text-slate-950">{t('Settings')}</h2>
            <p className="mt-1 max-w-2xl text-xs font-medium leading-relaxed text-slate-500 sm:text-sm">
              {t('Configure appearance, notifications, diagnostics, system updates, and account security for this browser and Hub.')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleRefreshWorkspace()}
            >
              <RefreshCcw size={14} />
              {t('Refresh and release resources')}
            </Button>
            {onSignOut ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-red-600 hover:bg-red-50 hover:text-red-700"
                onClick={() => void onSignOut()}
              >
                <LogOut size={14} />
                {t('Sign out')}
              </Button>
            ) : null}
            {onClose ? (
              <button
                type="button"
                className="settings-glass-close"
                onClick={onClose}
                aria-label={t('Close')}
                title={t('Close')}
                data-testid="settings-modal-close"
              >
                <X size={16} />
              </button>
            ) : null}
          </div>
        </div>
        {refreshBlocked ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs font-medium text-amber-800" role="status">
            <span>{t('Finish saving, sending, recording or attaching files, and close active terminals before refreshing. Nothing has been cleared.')}</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => setRefreshBlocked(false)}>{t('Close')}</Button>
          </div>
        ) : null}
      </Card>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void handleRefreshWorkspace()}
          >
            <RefreshCcw size={14} />
            {t('Refresh and release resources')}
          </Button>
          {onSignOut ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-red-600 hover:bg-red-50 hover:text-red-700 dark:text-red-400 dark:hover:bg-red-950/40"
              onClick={() => void onSignOut()}
            >
              <LogOut size={14} />
              {t('Sign out')}
            </Button>
          ) : null}
          {refreshBlocked ? (
            <div className="w-full flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs font-medium text-amber-800 dark:border-amber-700/50 dark:bg-amber-950/40 dark:text-amber-200" role="status">
              <span>{t('Finish saving, sending, recording or attaching files, and close active terminals before refreshing. Nothing has been cleared.')}</span>
              <Button type="button" variant="ghost" size="sm" onClick={() => setRefreshBlocked(false)}>{t('Close')}</Button>
            </div>
          ) : null}
        </div>
      )}

      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        <Card className="settings-page-nav flex shrink-0 flex-col gap-1.5 border-white/80 bg-white/84 p-3 shadow-sm lg:min-h-0 lg:overflow-y-auto">
          <nav className="grid gap-1.5" aria-label={t('Settings sections')}>
            {navSections.map(item => {
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setSection(item.id)}
                  className={cn(
                    'settings-nav-item flex w-full items-start gap-3 rounded-2xl border px-3 py-2.5 text-left transition',
                    active
                      ? 'is-active border-blue-300 bg-blue-50/85 text-blue-900 shadow-sm'
                      : 'border-transparent bg-transparent text-slate-600 hover:border-slate-200/80 hover:bg-slate-50/80 hover:text-slate-900',
                  )}
                >
                  <span className={cn(
                    'mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-xl',
                    active ? 'bg-blue-600 text-white shadow-sm' : 'bg-slate-100 text-slate-500',
                  )}>
                    {item.icon}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-bold">{item.label}</span>
                    <span className="mt-0.5 block truncate text-[0.7rem] opacity-75">{item.description}</span>
                  </span>
                </button>
              );
            })}
          </nav>
        </Card>

        <Card className="settings-page-content flex min-h-0 flex-1 flex-col overflow-y-auto border-white/80 bg-white/88 p-5 shadow-sm">
          {section === 'appearance' ? (
            <div className="space-y-6">
              <header className="border-b border-slate-200/80 pb-4">
                <h3 className="text-lg font-black tracking-[-0.03em] text-slate-950">{t('Appearance & Language')}</h3>
                <p className="mt-1 text-xs text-slate-500">{t('Personalize color theme, interface language, and reading fonts.')}</p>
              </header>

              <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4">
                <div>
                  <h4 className="text-sm font-bold text-slate-900">{t('Color mode')}</h4>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {colorMode === 'dark' ? t('Dark mode is active across the workspace.') : t('Light mode is active across the workspace.')}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setColorMode(toggleWorkspaceColorMode(colorMode))}
                >
                  {colorMode === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
                  {t(colorMode === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode')}
                </Button>
              </section>

              <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4">
                <div>
                  <h4 className="text-sm font-bold text-slate-900">{t('Language')}</h4>
                  <p className="mt-0.5 text-xs text-slate-500">{t('Choose the display language for menus, labels, and notices.')}</p>
                </div>
                <select
                  name="settings-page-language"
                  aria-label={t('Language')}
                  value={locale}
                  onChange={event => setLocale(event.target.value as Locale)}
                  className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800"
                >
                  <option value="en">{t('English')}</option>
                  <option value="zh-CN">{t('Simplified Chinese')}</option>
                </select>
              </section>

              <section className="rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4">
                <FontPreferenceControls />
              </section>
            </div>
          ) : null}

          {section === 'behavior' ? (
            <div className="space-y-6">
              <header className="border-b border-slate-200/80 pb-4">
                <h3 className="text-lg font-black tracking-[-0.03em] text-slate-950">{t('Behavior & Sync')}</h3>
                <p className="mt-1 text-xs text-slate-500">{t('Tune completion feedback, motion preferences, and multi-session sync.')}</p>
              </header>

              <section className="space-y-4 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Sparkles size={16} className="text-blue-600" />
                    <h4 className="text-sm font-bold text-slate-900">{t('Session completion attention')}</h4>
                  </div>
                  <select
                    name="settings-page-completion-effect"
                    aria-label={t('Session completion attention')}
                    value={completionEffect}
                    onChange={event => saveCompletionEffect(event.target.value as CompletionEffect)}
                    className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800"
                  >
                    <option value="flash">{t('Flash · 3 clear highlights')}</option>
                    <option value="heartbeat">{t('Heartbeat · 3 visible pulses')}</option>
                    <option value="glow">{t('Glow only')}</option>
                    <option value="off">{t('Off')}</option>
                  </select>
                </div>
                <p className="text-xs text-slate-500">
                  {t('Focused sessions are quieter. Respects reduced motion. No repeated alerts for past completions.')}
                </p>
                <div className="completion-motion-guide">
                  {reducedMotion ? (
                    <p className="text-xs text-amber-700" role="status">
                      {t('System reduced motion is active: completion bounce/flash, running border light-stream, unread breathing, and Antigravity quota particles are paused and fall back to static styling.')}
                    </p>
                  ) : null}
                  <details className="mt-2 text-xs text-slate-600" open={reducedMotion || undefined}>
                    <summary className="cursor-pointer font-semibold text-slate-700">{t('How to re-enable system animations (prefers-reduced-motion)')}</summary>
                    <p className="mt-1 text-xs text-slate-500">{t('Affects completion swell/bounce & flash, running border light-stream, unread breathing, and Antigravity quota flow particles.')}</p>
                    <ul className="mt-2 list-disc space-y-1 pl-5">
                      <li>{t('Windows 11: Press Win + I → Settings → Accessibility → Visual effects → turn on Animation effects.')}</li>
                      <li>{t('Windows 10: Press Win + I → Settings → Ease of Access → Display → turn on Show animations in Windows.')}</li>
                      <li>{t('Windows Performance Options: Press Win + R → run SystemPropertiesPerformance → check Animate controls and elements inside windows (or Let Windows choose what\'s best for my computer) → OK.')}</li>
                      <li>{t('macOS: System Settings → Accessibility → Display → turn off Reduce motion.')}</li>
                      <li>{t('Linux: GNOME Settings → Accessibility → Seeing → turn off Reduce Animation (or enable animations in KDE System Settings).')}</li>
                      <li>{t('Browser DevTools check: Press F12 → Ctrl + Shift + P (Cmd + Shift + P on macOS) → search prefers-reduced-motion → choose Do not emulate CSS prefers-reduced-motion, then refresh or restart the browser.')}</li>
                    </ul>
                  </details>
                </div>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <Button type="button" variant="secondary" size="sm" onClick={downloadCompletionDiagnostics}>
                    <Download size={14} />
                    {t('Download animation diagnostics')}
                  </Button>
                  <small className="text-xs text-slate-500">{t('Recent state and playback only; no message content. Kept in memory until refresh.')}</small>
                </div>
              </section>

              <WorkspaceSyncSettings />
            </div>
          ) : null}

          {section === 'notifications' ? (
            <div className="space-y-6">
              <header className="border-b border-slate-200/80 pb-4">
                <h3 className="text-lg font-black tracking-[-0.03em] text-slate-950">{t('Notifications & Channels')}</h3>
                <p className="mt-1 text-xs text-slate-500">{t('Manage browser completion alerts and external messaging bindings.')}</p>
              </header>

              <section className="space-y-3 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4">
                <h4 className="text-sm font-bold text-slate-900">{t('Notifications')}</h4>
                <p className="text-xs text-slate-600">
                  {t(permission === 'granted' && enabled ? 'Enabled' : permission === 'denied' ? 'Blocked in browser settings' : 'Not enabled')} · {t('This browser only. Keep AgentOpsDeck open in a tab to receive run results.')}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void changeNotifications()}>
                    {t(permission === 'granted' && enabled ? 'Send test notification' : 'Enable notifications')}
                  </Button>
                  {enabled && permission === 'granted' ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        try {
                          localStorage.setItem('agentopsdeck.notifications', 'off');
                          setEnabled(false);
                        } catch {
                          setError(t('Browser storage unavailable.'));
                        }
                      }}
                    >
                      {t('Turn off')}
                    </Button>
                  ) : null}
                </div>
              </section>

              <Suspense fallback={<p role="status" className="text-xs text-slate-500">{t('Loading…')}</p>}>
                <WeixinSettings />
              </Suspense>
            </div>
          ) : null}

          {section === 'diagnostics' ? (
            <div className="space-y-6">
              <header className="border-b border-slate-200/80 pb-4">
                <h3 className="text-lg font-black tracking-[-0.03em] text-slate-950">{t('Diagnostics & Updates')}</h3>
                <p className="mt-1 text-xs text-slate-500">{t('Inspect client refresh governance, browser diagnostics, and AgentOpsDeck release updates.')}</p>
              </header>

              <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4 dark:border-slate-700/70 dark:bg-slate-900/50">
                <div className="min-w-0 flex-1">
                  <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100">{t('Hub & Connector updates')}</h4>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {t('Hub and Connector version updates are managed centrally in Control Plane → Hub & System.')}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    window.location.hash = '#/tab/gateway/system';
                    onClose?.();
                  }}
                >
                  {t('Manage updates')}
                </Button>
              </section>

              <Suspense fallback={<p role="status" className="text-xs text-slate-500">{t('Loading…')}</p>}>
                <BrowserDiagnosticsSettings />
              </Suspense>
            </div>
          ) : null}

          {section === 'account' ? (
            <div className="space-y-6">
              <header className="border-b border-slate-200/80 pb-4">
                <h3 className="text-lg font-black tracking-[-0.03em] text-slate-950">{t('Security & Account')}</h3>
                <p className="mt-1 text-xs text-slate-500">{t('Manage passkeys for this Hub and control your active sign-in session.')}</p>
              </header>

              <section className="space-y-3 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4">
                <div className="flex items-center gap-2">
                  <KeyRound size={16} className="text-blue-600" />
                  <h4 className="text-sm font-bold text-slate-900">{t('Passkeys')}</h4>
                </div>
                <p className="break-all text-xs text-slate-600">
                  {t('Sign in to this Hub at {host}. Passkeys do not configure or unlock a Connector.', { host: window.location.hostname })}
                </p>
                {passkeyUnavailableReason() ? <p className="text-xs text-amber-800">{translate(passkeyUnavailableReason()!)}</p> : null}
                {keyLoading ? (
                  <p role="status" className="text-xs text-slate-500">{t('Loading passkeys…')}</p>
                ) : keyLoadError ? (
                  <div className="space-y-2">
                    <p role="alert" className="text-xs text-red-700">{t(keyRegistrationSaved
                      ? 'Passkey saved, but the list could not be refreshed. Retry loading the list; do not register again.'
                      : 'Passkeys could not be loaded. Check your connection and retry. No changes were made.')}</p>
                    <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => { setKeyLoading(true); setKeyLoadAttempt(value => value + 1); }}>
                      {t('Retry loading passkeys')}
                    </Button>
                  </div>
                ) : keyAccess ? (
                  <>
                    <div className="flex flex-wrap items-end gap-2">
                      <label className="min-w-[200px] flex-1 text-xs font-semibold text-slate-700">
                        {t('Device label')}
                        <input
                          name="settings-passkey-label"
                          className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                          placeholder={t('My device')}
                          maxLength={80}
                          value={label}
                          onChange={event => setLabel(event.target.value)}
                        />
                      </label>
                      <Button size="sm" disabled={busy || !!passkeyUnavailableReason()} onClick={() => void addKey()}>
                        {t(busy ? 'Please wait…' : 'Add passkey')}
                      </Button>
                    </div>
                    <ul className="space-y-2">
                      {keys.map(key => (
                        <li key={key.id} className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-white/80 px-3 py-2">
                          <div className="min-w-0">
                            <p className="truncate text-xs font-bold text-slate-900">{key.label}</p>
                            <p className="text-[0.7rem] text-slate-500">{key.lastUsedAt ? t('Last used {date}', { date: new Date(key.lastUsedAt).toLocaleDateString(locale) }) : t('Not used yet')}</p>
                          </div>
                          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void revoke(key)}>{t('Remove')}</Button>
                        </li>
                      ))}
                    </ul>
                    {!keys.length ? <p className="text-xs text-slate-500">{t('No passkeys registered. Your access key remains available.')}</p> : null}
                  </>
                ) : (
                  <p className="text-xs text-slate-500">{t('Passkey management requires this Hub’s operator sign-in. Member access is unchanged.')}</p>
                )}
              </section>

              {onSignOut ? (
                <section className="settings-page-danger-card flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-red-200/80 bg-red-50/60 p-4">
                  <div>
                    <h4 className="text-sm font-bold text-red-700">{t('Sign out')}</h4>
                    <p className="mt-0.5 text-xs text-red-600/85">{t('End your authenticated session on this browser. Active agent tasks continue running on the Hub.')}</p>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="border-red-200 text-red-700 hover:bg-red-100"
                    onClick={() => void onSignOut()}
                  >
                    <LogOut size={14} />
                    {t('Sign out')}
                  </Button>
                </section>
              ) : null}
            </div>
          ) : null}

          {error ? <p role="alert" className="mt-4 text-xs font-semibold text-red-700">{translate(error)}</p> : null}
          {notice ? <p role="status" className="mt-4 text-xs font-semibold text-slate-700">{notice}</p> : null}
        </Card>
      </div>
    </div>
  );
}
