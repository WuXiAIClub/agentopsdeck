import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Cloud, CloudOff } from 'lucide-react';
import { api, recoveryScope } from '../api';
import { LayoutSync } from '../lib/layout-sync';
import { useI18n } from '../lib/i18n';

export type UseLayoutSyncOptions = {
  enabled?: boolean | undefined;
  paused?: boolean | undefined;
  debounceMs?: number | undefined;
  equivalent?: ((a: string, b: string) => boolean) | undefined;
  merge?: ((input: { local: string; remote: string; base: string | null | undefined; initialBoot: boolean }) => string | null) | undefined;
  shouldAutoApplyRemote?: (() => boolean) | undefined;
};

export function useLayoutSync(
  kind: 'current' | 'saved',
  scope: string | undefined,
  value: string,
  apply: (value: string) => boolean,
  options?: UseLayoutSyncOptions,
) {
  const enabled = options?.enabled !== false;
  const paused = options?.paused === true;
  const applyRef = useRef(apply); applyRef.current = apply;
  const enabledRef = useRef(enabled); enabledRef.current = enabled;
  const equivalentRef = useRef(options?.equivalent); equivalentRef.current = options?.equivalent;
  const mergeRef = useRef(options?.merge); mergeRef.current = options?.merge;
  const shouldAutoApplyRef = useRef(options?.shouldAutoApplyRemote); shouldAutoApplyRef.current = options?.shouldAutoApplyRemote;
  const pendingKey = scope ? `agentopsdeck:layout-sync-pending:${scope}:${kind}` : undefined;
  const sync = useMemo(() => new LayoutSync(value, {
    load: signal => api.workspaceLayouts(kind, signal),
    save: (doc, signal) => api.saveWorkspaceLayouts(kind, doc, signal),
    current: () => enabledRef.current && !!scope && scope === recoveryScope(),
    apply: next => applyRef.current(next),
    visible: () => document.visibilityState !== 'hidden',
    debounceMs: options?.debounceMs,
    equivalent: (a, b) => Boolean(equivalentRef.current?.(a, b)),
    merge: input => mergeRef.current ? mergeRef.current(input) : null,
    ...(options?.shouldAutoApplyRemote ? { shouldAutoApplyRemote: () => shouldAutoApplyRef.current ? shouldAutoApplyRef.current() : true } : {}),
    pending: () => {
      try {
        const raw = pendingKey && localStorage.getItem(pendingKey);
        if (!raw) return undefined;
        const parsed = JSON.parse(raw);
        return parsed === null || (Number.isSafeInteger(parsed?.revision) && parsed.revision >= 0 && (parsed.content === null || typeof parsed.content === 'string')) ? parsed : null;
      } catch { return undefined; }
    },
    checkpoint: base => {
      if (!pendingKey || scope !== recoveryScope()) return;
      try { if (base === undefined) localStorage.removeItem(pendingKey); else localStorage.setItem(pendingKey, JSON.stringify(base)); } catch { /* Existing local layout remains usable. */ }
    },
  }), [scope, kind, options?.debounceMs]);
  useEffect(() => {
    if (!enabled) {
      sync.stop();
      return;
    }
    let lastFocus = Date.now();
    const focus = () => { if (Date.now() - lastFocus > 30_000) { lastFocus = Date.now(); sync.retry(); } };
    const visibility = () => { if (document.visibilityState !== 'hidden') { lastFocus = Date.now(); sync.retry(); } };
    sync.start(); window.addEventListener('online', sync.retry); window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', visibility);
    return () => { sync.stop(); window.removeEventListener('online', sync.retry); window.removeEventListener('focus', focus); document.removeEventListener('visibilitychange', visibility); };
  }, [sync, enabled]);
  useEffect(() => {
    if (!enabled || paused) return;
    sync.edit(value);
  }, [sync, value, enabled, paused]);
  return sync;
}
export function LayoutSyncStatus({ sync, showConflictBanner = true }: { sync: LayoutSync; showConflictBanner?: boolean }) {
  const { t } = useI18n();
  const phase = useSyncExternalStore(sync.subscribe, sync.snapshot);
  const [open, setOpen] = useState(false);
  const [dismissedConflict, setDismissedConflict] = useState(false);
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (phase !== 'conflict') setDismissedConflict(false);
  }, [phase]);

  const label = t(phase === 'conflict' ? 'Layout changed on another device' : phase === 'offline' ? 'Layout saved locally · sync will retry' : phase === 'saved' ? 'Layout synced to your account' : 'Syncing layout…');
  const statusTitle = t(phase === 'conflict' ? 'Sync conflict' : phase === 'offline' ? 'Offline' : phase === 'saved' ? 'Synced' : 'Syncing');
  const tone = phase === 'conflict' ? 'warning' : phase === 'offline' ? 'danger' : phase === 'saved' ? 'ok' : 'syncing';

  const updatePosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn || typeof window === 'undefined') return;
    const rect = btn.getBoundingClientRect();
    const panelWidth = 264;
    const margin = 12;
    const rightSpace = window.innerWidth - rect.right;
    const left = rightSpace >= panelWidth + margin + 8
      ? rect.right + 10
      : Math.max(margin, Math.min(rect.left, window.innerWidth - panelWidth - margin));
    const top = Math.max(margin, Math.min(rect.top, window.innerHeight - 170));
    setAnchor({ left, top });
  }, []);

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    let frame: number | undefined;
    const schedulePosition = () => {
      if (frame !== undefined) return;
      frame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => { frame = undefined; updatePosition(); })
        : window.setTimeout(() => { frame = undefined; updatePosition(); }, 16);
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', schedulePosition, { passive: true });
    window.addEventListener('scroll', schedulePosition, { capture: true, passive: true });
    return () => {
      if (frame !== undefined) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
        else window.clearTimeout(frame);
      }
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', schedulePosition);
      window.removeEventListener('scroll', schedulePosition, true);
    };
  }, [open, updatePosition]);

  return (
    <div className="layout-sync-status" data-phase={phase}>
      <button
        ref={triggerRef}
        type="button"
        className={`layout-sync-trigger${open ? ' is-open' : ''}${phase === 'conflict' ? ' is-conflict' : phase === 'offline' ? ' is-offline' : ''}`}
        title={label}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          if (!open) updatePosition();
          setOpen(prev => !prev);
        }}
      >
        {phase === 'conflict' ? <AlertTriangle size={15} /> : phase === 'offline' ? <CloudOff size={15} /> : <Cloud size={15} />}
        {phase === 'conflict' ? <span className="layout-sync-badge is-warning" aria-hidden="true" /> : phase === 'offline' ? <span className="layout-sync-badge is-danger" aria-hidden="true" /> : null}
      </button>
      {showConflictBanner && phase === 'conflict' && !dismissedConflict && typeof document !== 'undefined' ? createPortal(
        <div className="layout-sync-conflict-banner" role="alert" data-testid="layout-sync-conflict-banner">
          <AlertTriangle size={15} className="layout-sync-conflict-icon" aria-hidden="true" />
          <div className="layout-sync-conflict-body">
            <strong>{t('Sync conflict')}</strong>
            <span>{label}</span>
          </div>
          <div className="layout-sync-conflict-actions">
            <button type="button" className="layout-sync-btn is-primary" onClick={() => { sync.useRemote(); setOpen(false); }}>
              {t('Use account layout')}
            </button>
            <button type="button" className="layout-sync-btn" onClick={() => { sync.keepLocal(); setOpen(false); }}>
              {t('Use this device’s layout')}
            </button>
            <button type="button" className="layout-sync-conflict-close" aria-label={t('Dismiss')} onClick={() => setDismissedConflict(true)}>
              ×
            </button>
          </div>
        </div>,
        document.body,
      ) : null}
      {open && anchor && typeof document !== 'undefined' ? createPortal(
        <div
          ref={popoverRef}
          className="layout-sync-popover"
          role="dialog"
          aria-label={t('Layout sync')}
          style={{ left: `${anchor.left}px`, top: `${anchor.top}px` }}
        >
          <div className="layout-sync-popover-head">
            <span className={`layout-sync-dot is-${tone}`} aria-hidden="true" />
            <strong className="layout-sync-popover-title">{t('Layout sync')}</strong>
            <span className={`layout-sync-pill is-${tone}`}>{statusTitle}</span>
          </div>
          <p className="layout-sync-popover-desc" role="status">{label}</p>
          {phase === 'conflict' ? (
            <div className="layout-sync-popover-actions">
              <button type="button" className="layout-sync-btn is-primary" onClick={() => { sync.useRemote(); setOpen(false); }}>
                {t('Use account layout')}
              </button>
              <button type="button" className="layout-sync-btn" onClick={() => { sync.keepLocal(); setOpen(false); }}>
                {t('Use this device’s layout')}
              </button>
            </div>
          ) : phase === 'offline' ? (
            <div className="layout-sync-popover-actions">
              <button type="button" className="layout-sync-btn is-primary" onClick={() => { sync.retry(); setOpen(false); }}>
                {t('Retry')}
              </button>
            </div>
          ) : null}
        </div>,
        document.body,
      ) : null}
    </div>
  );
}
