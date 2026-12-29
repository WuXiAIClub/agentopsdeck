import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  isAodSelfUpdateActivePhase,
  type AodAutoUpdateSchedulePolicy,
  type AodReleaseChannel,
  type AodSelfUpdatePhase,
  type AodSelfUpdateSnapshot,
} from '@agentopsdeck/shared';
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  GitBranch,
  Loader2,
  RefreshCw,
  RotateCw,
  Terminal,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../lib/i18n';
import type { TranslationKey } from '../lib/translations';
import { confirmAction } from './ui/confirm';
import { AutoUpdateScheduleControl } from './AutoUpdateScheduleControl';
import './aod-self-update.css';

function phaseLabelKey(phase: AodSelfUpdatePhase): TranslationKey {
  switch (phase) {
    case 'checking': return 'Checking for updates…';
    case 'fetching': return 'Fetching latest main…';
    case 'pulling': return 'Pulling latest commits…';
    case 'installing': return 'Installing dependencies…';
    case 'building': return 'Building AgentOpsDeck…';
    case 'staging': return 'Staging candidate release…';
    case 'draining': return 'Draining active agent runs…';
    case 'restarting': return 'Restarting AgentOpsDeck…';
    case 'succeeded': return 'Update complete';
    case 'failed': return 'Update failed';
    default: return 'Ready';
  }
}

function shortCommit(hash: string | undefined): string {
  if (!hash) return '—';
  return hash.slice(0, 7);
}

export default function AodSelfUpdatePanel({
  mode = 'card',
  onClose,
}: {
  mode?: 'card' | 'dialog';
  onClose?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<AodSelfUpdateSnapshot>();
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  const [reconnected, setReconnected] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (mode !== 'dialog') return;
    const dialog = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog && !dialog.open) {
      try { dialog.showModal(); } catch { /* ignore */ }
    }
    return () => {
      if (dialog?.open) dialog.close();
      if (previous?.isConnected) previous.focus();
    };
  }, [mode]);

  const loadStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api.systemUpdateStatus(signal);
      if (!mounted.current) return;
      setSnapshot(res.update);
      setError(undefined);
      setLoading(false);
      return res.update;
    } catch (err) {
      if (!mounted.current || (err instanceof DOMException && err.name === 'AbortError')) return;
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
      return undefined;
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => controller.abort();
  }, [loadStatus]);

  const isActive = snapshot ? isAodSelfUpdateActivePhase(snapshot.phase) : false;

  useEffect(() => {
    if (!snapshot || !isAodSelfUpdateActivePhase(snapshot.phase)) return;
    let cancelled = false;
    let inFlight = false;
    let timerId: number | undefined;
    const expectedRevision = snapshot.targetCommit;
    const wasRestarting = snapshot.phase === 'restarting';
    const scheduleNext = () => {
      if (cancelled) return;
      timerId = window.setTimeout(() => {
        if (cancelled || inFlight) return;
        inFlight = true;
        void api.systemUpdateStatus().then(res => {
          if (cancelled || !mounted.current) return;
          setSnapshot(res.update);
          if (
            wasRestarting
            && (res.update.phase === 'succeeded'
              || (expectedRevision && res.update.currentRevision && expectedRevision.startsWith(res.update.currentRevision)))
          ) {
            setReconnected(true);
          }
        }).catch(() => {
          /* Expected transiently while the server restarts */
        }).finally(() => {
          inFlight = false;
          scheduleNext();
        });
      }, 2000);
    };
    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [snapshot?.phase, snapshot?.targetCommit]);

  const activeChannel: AodReleaseChannel = snapshot?.channel ?? 'stable';

  const handleCheck = async (channelOverride?: AodReleaseChannel) => {
    if (checking || isActive) return;
    const targetChannel = channelOverride ?? activeChannel;
    setChecking(true);
    setError(undefined);
    try {
      const res = await api.checkSystemUpdate({ channel: targetChannel });
      if (!mounted.current) return;
      setSnapshot(res.update);
    } catch (err) {
      if (!mounted.current) return;
      setError(err instanceof Error ? err.message : String(err));
      void loadStatus();
    } finally {
      if (mounted.current) setChecking(false);
    }
  };

  const handleChannelSelect = (nextChannel: AodReleaseChannel) => {
    if (checking || isActive || starting || nextChannel === activeChannel) return;
    void handleCheck(nextChannel);
  };

  const handleApply = async () => {
    if (!snapshot || starting || isActive) return;
    const confirmed = await confirmAction({
      title: t('Update AgentOpsDeck now?'),
      description: snapshot.hasRestartUnit
        ? t('This will pull the latest commits from {remote}/{branch}, rebuild AgentOpsDeck, and restart the service.', { remote: snapshot.remote, branch: snapshot.branch })
        : t('This will pull the latest commits from {remote}/{branch} and rebuild AgentOpsDeck.', { remote: snapshot.remote, branch: snapshot.branch }),
      confirmLabel: t('Update AOD'),
    });
    if (!confirmed || !mounted.current) return;
    setStarting(true);
    setShowLogs(true);
    setReconnected(false);
    setError(undefined);
    try {
      const res = await api.applySystemUpdate({ channel: activeChannel });
      if (!mounted.current) return;
      setSnapshot(res.update);
    } catch (err) {
      if (!mounted.current) return;
      setError(err instanceof Error ? err.message : String(err));
      void loadStatus();
    } finally {
      if (mounted.current) setStarting(false);
    }
  };

  const handleRestart = async () => {
    if (!snapshot?.hasRestartUnit || isActive || starting || checking) return;
    const confirmed = await confirmAction({
      title: t('Restart Hub service?'),
      description: t('The server will wait for active (non-detached) agent runs to finish before restarting, and save any remaining sessions for automatic resume.'),
      confirmLabel: t('Safe restart'),
    });
    if (!confirmed || !mounted.current) return;
    setStarting(true);
    setShowLogs(true);
    setReconnected(false);
    setError(undefined);
    try {
      const res = await api.restartSystem();
      if (!mounted.current) return;
      setSnapshot(res.update);
    } catch (err) {
      if (!mounted.current) return;
      setError(err instanceof Error ? err.message : String(err));
      void loadStatus();
    } finally {
      if (mounted.current) setStarting(false);
    }
  };

  const handleForceRestart = async () => {
    if (!snapshot || snapshot.phase !== 'draining' || starting) return;
    const confirmed = await confirmAction({
      title: t('Force restart immediately?'),
      description: t('Active sessions will be saved to the auto-resume ledger and resumed automatically after AgentOpsDeck restarts.'),
      confirmLabel: t('Force restart now'),
    });
    if (!confirmed || !mounted.current) return;
    setStarting(true);
    setError(undefined);
    try {
      const res = await api.applySystemUpdate({ channel: activeChannel, forceRestart: true });
      if (!mounted.current) return;
      setSnapshot(res.update);
    } catch (err) {
      if (!mounted.current) return;
      setError(err instanceof Error ? err.message : String(err));
      void loadStatus();
    } finally {
      if (mounted.current) setStarting(false);
    }
  };

  const handleSaveSchedule = async (policy: AodAutoUpdateSchedulePolicy) => {
    const res = await api.updateSystemUpdateSchedule(policy);
    if (mounted.current) setSnapshot(res.update);
  };

  const behindCount = snapshot?.behindCount ?? 0;
  const hasUpdates = Boolean(snapshot?.configured && behindCount > 0);
  const hasNewReleaseTag = Boolean(snapshot?.configured && snapshot.hasNewReleaseTag && snapshot.latestTag);
  const canApply = Boolean(snapshot?.configured && !isActive && !starting && !checking && !snapshot.workingTreeDirty);

  const body = (
    <div className="aod-self-update-card" data-aod-self-update>
      <div className="aod-self-update-head">
        <div className="aod-self-update-title">
          <ArrowUpCircle size={18} aria-hidden="true" />
          <div>
            <h3>{t('AgentOpsDeck Update')}</h3>
            <p className="aod-self-update-sub">
              {snapshot
                ? t('Version {version} · rev {revision} · {remote}/{branch}', {
                  version: snapshot.currentVersion,
                  revision: shortCommit(snapshot.currentRevision),
                  remote: snapshot.remote,
                  branch: snapshot.branch,
                })
                : t('Loading update status…')}
            </p>
          </div>
        </div>
        <div className="aod-self-update-head-actions">
          {snapshot && (
            <span
              className={`aod-self-update-pill is-${isActive ? 'active' : snapshot.phase === 'failed' ? 'failed' : (hasNewReleaseTag || hasUpdates) ? 'available' : snapshot.upToDate ? 'current' : 'idle'}`}
              data-update-phase={snapshot.phase}
            >
              {isActive ? <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                : snapshot.phase === 'failed' ? <AlertTriangle size={12} aria-hidden="true" />
                  : !hasNewReleaseTag && snapshot.upToDate ? <CheckCircle2 size={12} aria-hidden="true" />
                    : <GitBranch size={12} aria-hidden="true" />}
              <span>
                {isActive
                  ? t(phaseLabelKey(snapshot.phase))
                  : snapshot.phase === 'failed'
                    ? t(phaseLabelKey(snapshot.phase))
                    : hasNewReleaseTag
                      ? t('New release {tag}', { tag: snapshot.latestTag ?? '' })
                      : hasUpdates
                        ? t('{count} update(s) available', { count: behindCount })
                        : snapshot.upToDate
                          ? t('Up to date')
                          : t(phaseLabelKey(snapshot.phase))}
              </span>
            </span>
          )}
          {mode === 'dialog' && onClose && (
            <button type="button" className="aod-self-update-close" onClick={onClose} aria-label={t('Close')}>
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {loading && !snapshot ? (
        <p className="aod-self-update-note">{t('Loading update status…')}</p>
      ) : snapshot && !snapshot.configured ? (
        <div className="aod-self-update-notice">
          <AlertTriangle size={14} aria-hidden="true" />
          <div>
            <strong>{t('Web self-update is not enabled')}</strong>
            <p>{snapshot.reason ?? t('Set AOD_SELF_UPDATE_ENABLED=true and AOD_SELF_UPDATE_REPO_DIR on the server to enable one-click updates.')}</p>
          </div>
        </div>
      ) : snapshot ? (
        <>
          <div className="aod-self-update-channel-row" role="group" aria-label={t('Release channel')}>
            <div className="aod-self-update-channel-label">
              <span>{t('Release channel')}</span>
              <span className={`aod-self-update-channel-badge ${activeChannel === 'preview' ? 'is-preview' : 'is-stable'}`}>
                {activeChannel === 'preview' ? t('Preview (dev)') : t('Stable (main)')}
              </span>
            </div>
            <div className="aod-self-update-channel-toggle">
              <button
                type="button"
                className={`aod-self-update-channel-btn ${activeChannel === 'stable' ? 'is-active' : ''}`}
                disabled={checking || isActive || starting}
                aria-pressed={activeChannel === 'stable'}
                onClick={() => handleChannelSelect('stable')}
              >
                {t('Stable (main)')}
              </button>
              <button
                type="button"
                className={`aod-self-update-channel-btn ${activeChannel === 'preview' ? 'is-active' : ''}`}
                disabled={checking || isActive || starting}
                aria-pressed={activeChannel === 'preview'}
                onClick={() => handleChannelSelect('preview')}
              >
                {t('Preview (dev)')}
              </button>
            </div>
          </div>

          <div className="aod-self-update-meta">
            <div>
              <span>{t('Current release')}</span>
              <code>{snapshot.currentTag ?? `v${snapshot.currentVersion}`}</code>
            </div>
            <div>
              <span>{t('Latest release tag')}</span>
              <code>{snapshot.latestTag ?? '—'}</code>
            </div>
            <div>
              <span>{t('Local commit')}</span>
              <code>{shortCommit(snapshot.localCommit ?? snapshot.currentRevision)}</code>
            </div>
            <div>
              <span>{t('Remote latest')}</span>
              <code>{shortCommit(snapshot.remoteCommit)}</code>
            </div>
            <div>
              <span>{t('Release staging')}</span>
              <strong>{t(snapshot.hasReleaseStaging ? 'Configured' : 'In-place')}</strong>
            </div>
            <div>
              <span>{t('Auto restart')}</span>
              <strong>{t(snapshot.hasRestartUnit ? 'Enabled' : 'Manual')}</strong>
            </div>
          </div>

          {snapshot.daemonStatus && snapshot.daemonStatus.length > 0 && (
            <div className="aod-self-update-daemons" data-update-daemon-status>
              <span className="aod-self-update-daemons-label">{t('Restart protection')}</span>
              <div className="aod-self-update-daemons-list">
                {snapshot.daemonStatus.filter(item => item.enabled).map(item => (
                  <span
                    key={item.runtime}
                    className={`aod-self-update-daemon-pill ${item.mode === 'daemon' ? 'is-daemon' : 'is-drain'}`}
                    title={item.endpoint ?? undefined}
                  >
                    <strong>{item.runtime}</strong>
                    <span>
                      {item.mode === 'daemon'
                        ? item.autoStart
                          ? t('Daemon (auto-start)')
                          : t('Detached daemon')
                        : t('Drain & auto-resume')}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          )}
          {(!snapshot.daemonStatus || snapshot.daemonStatus.length === 0) && snapshot.detachedRuntimes && (snapshot.detachedRuntimes.codex || snapshot.detachedRuntimes.antigravity) && (
            <div className="aod-self-update-daemons" data-detached-runtimes>
              <span className="aod-self-update-daemons-label">{t('Zero-interruption daemons')}</span>
              <div className="aod-self-update-daemons-badges">
                {snapshot.detachedRuntimes.codex && (
                  <span
                    className={`aod-self-update-daemon-badge ${snapshot.detachedRuntimes.codex.connected ? 'is-connected' : snapshot.detachedRuntimes.codex.configured ? 'is-configured' : 'is-standard'}`}
                    data-detached-runtime="codex"
                  >
                    <span>{t('Codex')}</span>
                    <strong>
                      {snapshot.detachedRuntimes.codex.connected
                        ? t('Detached')
                        : snapshot.detachedRuntimes.codex.configured
                          ? t('Reconnecting')
                          : t('In-process')}
                    </strong>
                  </span>
                )}
                {snapshot.detachedRuntimes.antigravity && (
                  <span
                    className={`aod-self-update-daemon-badge ${snapshot.detachedRuntimes.antigravity.connected ? 'is-connected' : snapshot.detachedRuntimes.antigravity.configured ? 'is-configured' : 'is-standard'}`}
                    data-detached-runtime="antigravity"
                  >
                    <span>{t('Antigravity')}</span>
                    <strong>
                      {snapshot.detachedRuntimes.antigravity.connected
                        ? t('Detached')
                        : snapshot.detachedRuntimes.antigravity.configured
                          ? t('Reconnecting')
                          : t('In-process')}
                    </strong>
                  </span>
                )}
              </div>
            </div>
          )}

          {hasNewReleaseTag && (
            <div className="aod-self-update-notice is-release" role="status" data-new-release-tag={snapshot.latestTag}>
              <ArrowUpCircle size={14} aria-hidden="true" />
              <div>
                <strong>{t('New release {tag} is available', { tag: snapshot.latestTag ?? '' })}</strong>
                <p>{t('Auto-update alerts follow release tags rather than individual branch commits.')}</p>
              </div>
            </div>
          )}

          {snapshot.workingTreeDirty && (
            <div className="aod-self-update-notice is-warn" role="status">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{t('Repository working tree has uncommitted changes. Clean or stash them before updating.')}</span>
            </div>
          )}

          {snapshot.phase === 'draining' && (
            <div className="aod-self-update-notice is-warn" role="status" data-update-draining>
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              <span>
                {t('Waiting for {count} active agent run(s) to finish before restarting…', {
                  count: snapshot.drainingActiveRuns ?? 1,
                })}
              </span>
              <button
                type="button"
                className="aod-self-update-reload-btn"
                disabled={starting}
                onClick={() => void handleForceRestart()}
              >
                <span>{t('Force restart now')}</span>
              </button>
            </div>
          )}

          {snapshot.resumedSessions && snapshot.resumedSessions.length > 0 && (
            <div className="aod-self-update-notice is-success" role="status" data-resumed-sessions={snapshot.resumedSessions.length}>
              <CheckCircle2 size={14} aria-hidden="true" />
              <span>
                {t('Auto-resumed {count} interrupted session(s) after restart.', {
                  count: snapshot.resumedSessions.length,
                })}
              </span>
            </div>
          )}

          {reconnected && (
            <div className="aod-self-update-notice is-success" role="status">
              <CheckCircle2 size={14} aria-hidden="true" />
              <span>{t('AgentOpsDeck restarted on the latest build.')}</span>
              <button type="button" className="aod-self-update-reload-btn" onClick={() => window.location.reload()}>
                <RotateCw size={12} aria-hidden="true" />
                <span>{t('Reload page')}</span>
              </button>
            </div>
          )}

          {(error || snapshot.error) && (
            <div className="aod-self-update-notice is-error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{error ?? snapshot.error}</span>
            </div>
          )}

          {snapshot.commits && snapshot.commits.length > 0 && (
            <div className="aod-self-update-commits">
              <h4>{t('Pending commits on {remote}/{branch}', { remote: snapshot.remote, branch: snapshot.branch })}</h4>
              <ul>
                {snapshot.commits.slice(0, 8).map(commit => (
                  <li key={commit.hash}>
                    <code>{commit.shortHash}</code>
                    <span>{commit.subject}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <AutoUpdateScheduleControl
            schedule={snapshot.autoUpdateSchedule}
            disabled={isActive || starting}
            fieldPrefix="hub-self-update"
            onSave={handleSaveSchedule}
          />

          <div className="aod-self-update-actions">
            <button
              type="button"
              className="aod-self-update-btn"
              disabled={checking || isActive}
              onClick={() => void handleCheck()}
            >
              <RefreshCw size={13} className={checking ? 'animate-spin' : undefined} aria-hidden="true" />
              <span>{t(checking ? 'Checking…' : 'Check for updates')}</span>
            </button>
            <button
              type="button"
              className="aod-self-update-btn is-primary"
              disabled={!canApply}
              onClick={() => void handleApply()}
            >
              {isActive || starting ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <ArrowUpCircle size={13} aria-hidden="true" />}
              <span>{t(isActive ? phaseLabelKey(snapshot.phase) : 'Update AOD')}</span>
            </button>
            {snapshot.hasRestartUnit && (
              <button
                type="button"
                className="aod-self-update-btn"
                disabled={isActive || starting || checking}
                onClick={() => void handleRestart()}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>{t('Restart Hub')}</span>
              </button>
            )}
            {snapshot.logs.length > 0 && (
              <button
                type="button"
                className="aod-self-update-btn is-subtle"
                aria-expanded={showLogs}
                onClick={() => setShowLogs(prev => !prev)}
              >
                <Terminal size={13} aria-hidden="true" />
                <span>{t(showLogs ? 'Hide logs' : 'View logs')}</span>
              </button>
            )}
          </div>

          {showLogs && snapshot.logs.length > 0 && (
            <pre className="aod-self-update-logs" aria-label={t('Update logs')}>
              {snapshot.logs.join('\n')}
            </pre>
          )}
        </>
      ) : null}
    </div>
  );

  if (mode === 'dialog') {
    const dialogNode = (
      <dialog
        ref={dialogRef}
        className="aod-self-update-dialog"
        aria-label={t('AgentOpsDeck Update')}
        onCancel={event => { event.preventDefault(); onClose?.(); }}
        onClose={() => onClose?.()}
        onClick={event => { if (event.target === dialogRef.current) onClose?.(); }}
      >
        {body}
      </dialog>
    );
    return typeof document === 'undefined' ? dialogNode : createPortal(dialogNode, document.body);
  }

  return body;
}
