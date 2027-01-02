import { useCallback, useEffect, useRef, useState, lazy, Suspense } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  ArrowUpCircle,
  Check,
  ChevronRight,
  Copy,
  Cpu,
  HardDrive,
  KeyRound,
  Loader2,
  Lock,
  Pencil,
  RefreshCcw,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  Terminal,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  AGENTOPSDECK_BUILD,
  AGENTOPSDECK_VERSION,
  CONNECTOR_PROTOCOL,
  isAodSelfUpdateActivePhase,
  negotiateConnectorProtocol,
  type AodAutoUpdateSchedulePolicy,
  type AodSelfUpdatePhase,
  type AodSelfUpdateSnapshot,
  type ConnectorCapabilities,
  type ConnectorUpdateStatus,
  type GatewayModelSetStatus,
} from '@agentopsdeck/shared';
import { api, recoveryEpoch, recoveryScope, type HubConnection, type HubUser } from '../api';
import { newCommandKey } from '../lib/command-recovery';
import { isReverseTunnelConnection, scoreConnectionHealth } from '../lib/connector-architecture';
import { isPlainEnter } from '../lib/ime';
import { useI18n } from '../lib/i18n';
const RuntimeCliUpdatesCard = lazy(() => import('./RuntimeCliUpdatesCard'));
import { cn } from '../lib/cn';
import {
  buildConnectorUpdateApplyPayload,
  canApplyConnectorUpdate,
  canRollbackConnectorUpdate,
  formatConnectorUpdateStatus,
  formatModelSetStatus,
} from '../lib/maintenance-controls';
import { AhpChat } from './AhpChat';
import { AutoUpdateScheduleControl } from './AutoUpdateScheduleControl';
import { EnvironmentExecutionSettings } from './ExecutionSetup';
import { AdmissionMaintenanceControls } from './admission-maintenance';
import type { ConnectionControlRecovery } from './connection-control-recovery';
import { LifecycleControls, type LifecycleRecovery } from './lifecycle-maintenance';
import type { MaintenanceRecovery } from './maintenance-recovery';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { confirmAction } from './ui/confirm';
import { Input } from './ui/input';

export type NodeRuntimeMeta = {
  caps?: ConnectorCapabilities | undefined;
  selfUpdate?: AodSelfUpdateSnapshot | undefined;
};

type WorkbenchTab = 'overview' | 'updates' | 'access' | 'advanced';

function envLabel(conn: HubConnection) {
  return conn.environmentLabel ?? conn.label ?? conn.id;
}

function ownerLabel(conn: HubConnection, users: HubUser[]) {
  return conn.ownerUserLabel
    ?? users.find((user) => user.id === conn.ownerUserId)?.label
    ?? conn.ownerUserId
    ?? 'default';
}

function connectionStatusBadge(conn: HubConnection): {
  labelKey: 'degraded' | 'disabled' | 'connected';
  variant: 'default' | 'running' | 'accent' | 'muted' | 'active';
  className?: string;
} {
  if (conn.status === 'degraded') {
    return {
      labelKey: 'degraded',
      variant: 'default',
      className: 'border-red-300 bg-red-50 text-red-700 dark:border-red-500/40 dark:bg-red-950/50 dark:text-red-300',
    };
  }
  if (conn.status === 'disabled') return { labelKey: 'disabled', variant: 'muted' };
  return { labelKey: 'connected', variant: 'running' };
}

function formatBytesCompact(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / (1024 ** 2)).toFixed(0)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KiB`;
  return `${bytes} B`;
}

function formatUptimeCompact(uptimeSec: number | undefined): string {
  if (typeof uptimeSec !== 'number' || !Number.isFinite(uptimeSec) || uptimeSec < 0) return '—';
  const days = Math.floor(uptimeSec / 86_400);
  const hours = Math.floor((uptimeSec % 86_400) / 3_600);
  const mins = Math.floor((uptimeSec % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function selfUpdatePhaseText(phase: AodSelfUpdatePhase | undefined, tr: ReturnType<typeof useI18n>['t']): string {
  switch (phase) {
    case 'checking': return tr('Checking for updates…');
    case 'fetching': return tr('Fetching latest main…');
    case 'pulling': return tr('Pulling latest commits…');
    case 'installing': return tr('Installing dependencies…');
    case 'building': return tr('Building AgentOpsDeck…');
    case 'staging': return tr('Staging candidate release…');
    case 'draining': return tr('Draining active agent runs…');
    case 'restarting': return tr('Restarting AgentOpsDeck…');
    case 'succeeded': return tr('Update complete');
    case 'failed': return tr('Update failed');
    default: return tr('Ready');
  }
}

export function NodeDetailWorkbench({
  conn,
  users,
  poolRole,
  cachedMeta,
  onMetaLoaded,
  recovery,
  controlRecovery,
  lifecycleRecovery,
  onDelete,
  onRename,
  onBackMobile,
}: {
  conn: HubConnection;
  users: HubUser[];
  poolRole?: 'primary' | 'failover' | undefined;
  cachedMeta?: NodeRuntimeMeta | undefined;
  onMetaLoaded?: ((connectionId: string, meta: NodeRuntimeMeta) => void) | undefined;
  recovery: MaintenanceRecovery;
  controlRecovery: ConnectionControlRecovery;
  lifecycleRecovery: LifecycleRecovery;
  onDelete: (id: string) => Promise<void>;
  onRename: (id: string, label: string) => Promise<void>;
  onBackMobile?: (() => void) | undefined;
}) {
  const { t: tr, locale } = useI18n();
  const [tab, setTab] = useState<WorkbenchTab>('overview');
  const [editing, setEditing] = useState(false);
  const [savingRename, setSavingRename] = useState(false);
  const [renameValue, setRenameValue] = useState(envLabel(conn));
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [pinging, setPinging] = useState(false);
  const [pingResult, setPingResult] = useState<{ ok: boolean; latencyMs?: number; error?: string }>();
  const [deleting, setDeleting] = useState(false);

  const [token, setToken] = useState('');
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [caps, setCaps] = useState<ConnectorCapabilities | undefined>(cachedMeta?.caps);
  const [model, setModel] = useState<GatewayModelSetStatus>();
  const [update, setUpdate] = useState<ConnectorUpdateStatus>();
  const [selfUpdate, setSelfUpdate] = useState<AodSelfUpdateSnapshot | undefined>(cachedMeta?.selfUpdate);
  const [selfUpdateBusy, setSelfUpdateBusy] = useState<'check' | 'apply'>();
  const [selfUpdateError, setSelfUpdateError] = useState<string>();
  const [showSelfUpdateLogs, setShowSelfUpdateLogs] = useState(false);
  const [terminalAccess, setTerminalAccess] = useState<{
    canManage: boolean;
    isLocal: boolean;
    enabled: boolean;
    canToggle: boolean;
    reason?: string;
  }>();
  const [terminalBusy, setTerminalBusy] = useState(false);
  const [terminalError, setTerminalError] = useState<string>();

  const generation = useRef(0);
  const pending = useRef(false);
  const onMetaLoadedRef = useRef(onMetaLoaded);
  onMetaLoadedRef.current = onMetaLoaded;

  const badge = connectionStatusBadge(conn);
  const isReverse = isReverseTunnelConnection(conn);
  const healthScore = scoreConnectionHealth(conn);
  const identity = JSON.stringify([
    recovery.scope,
    recovery.epoch,
    conn.id,
    conn.ownerUserId,
    conn.connectorUrl,
    conn.updatedAt,
    conn.status,
  ]);
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;

  useEffect(() => () => { currentIdentity.current = ''; }, []);

  useEffect(() => {
    setEditing(false);
    setRenameValue(envLabel(conn));
    setPingResult(undefined);
    setDeleting(false);
  }, [conn.id, conn.environmentLabel, conn.label]);

  useEffect(() => {
    generation.current++;
    const request = generation.current;
    const epoch = recovery.epoch;
    setCaps(cachedMeta?.caps);
    setSelfUpdate(cachedMeta?.selfUpdate);
    setModel(undefined);
    setUpdate(undefined);
    setSelfUpdateError(undefined);
    setSelfUpdateBusy(undefined);
    setShowSelfUpdateLogs(false);
    setError(undefined);
    setToken('');
    setBusy(undefined);
    setTerminalAccess(undefined);
    setTerminalError(undefined);

    const controller = new AbortController();
    if (conn.status !== 'disabled') {
      void Promise.allSettled([
        api.hubConnectionCapabilities(conn.id),
        api.hubSelfUpdateStatus(conn.id, controller.signal),
        api.hubUpdateStatus(conn.id),
      ]).then(([nextCaps, nextSelfUpdate, nextUpdate]) => {
        if (controller.signal.aborted || request !== generation.current || epoch !== recoveryEpoch()) return;
        const resolvedCaps = nextCaps.status === 'fulfilled' ? nextCaps.value : undefined;
        const resolvedSelfUpdate = nextSelfUpdate.status === 'fulfilled' ? nextSelfUpdate.value.update : undefined;
        if (resolvedCaps) setCaps(resolvedCaps);
        if (resolvedSelfUpdate) setSelfUpdate(resolvedSelfUpdate);
        if (nextUpdate.status === 'fulfilled') setUpdate(nextUpdate.value);
        if (resolvedCaps || resolvedSelfUpdate) {
          onMetaLoadedRef.current?.(conn.id, {
            ...(resolvedCaps ? { caps: resolvedCaps } : {}),
            ...(resolvedSelfUpdate ? { selfUpdate: resolvedSelfUpdate } : {}),
          });
        }
      });
    }
    if (conn.kind === 'local' && conn.status !== 'disabled') {
      void api.terminalAccessStatus(conn.id, controller.signal).then((status) => {
        if (!controller.signal.aborted) setTerminalAccess(status);
      }).catch(() => {});
    }
    return () => {
      generation.current++;
      controller.abort();
    };
  }, [conn.id, conn.ownerUserId, conn.updatedAt, conn.connectorUrl, conn.kind, conn.status, recovery.scope, recovery.epoch]);

  useEffect(() => {
    if (tab !== 'advanced' || conn.status === 'disabled' || model) return;
    let alive = true;
    const epoch = recovery.epoch;
    void api.hubModelSetStatus(conn.id)
      .then((res) => {
        if (alive && epoch === recoveryEpoch()) setModel(res);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [tab, conn.id, conn.status, model, recovery.epoch]);

  useEffect(() => {
    if (!selfUpdate || !isAodSelfUpdateActivePhase(selfUpdate.phase)) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (cancelled) return;
      void api.hubSelfUpdateStatus(conn.id).then((res) => {
        if (!cancelled) {
          setSelfUpdate(res.update);
          onMetaLoadedRef.current?.(conn.id, { selfUpdate: res.update });
        }
      }).catch(() => {
        /* Transient disconnect is expected while remote Connector restarts */
      });
    }, 2_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [conn.id, selfUpdate?.phase]);

  const toggleLocalTerminal = useCallback(async () => {
    if (!terminalAccess?.canToggle || terminalBusy) return;
    setTerminalBusy(true);
    setTerminalError(undefined);
    try {
      const next = await api.setTerminalAccess(conn.id, !terminalAccess.enabled);
      setTerminalAccess(next);
    } catch (cause) {
      setTerminalError(cause instanceof Error ? cause.message : tr('Unable to update terminal access.'));
    } finally {
      setTerminalBusy(false);
    }
  }, [conn.id, terminalAccess, terminalBusy, tr]);

  const refreshStatus = useCallback(async () => {
    if (pending.current) return;
    const epoch = recovery.epoch;
    const request = ++generation.current;
    setBusy('refresh');
    setError(undefined);
    const results = await Promise.allSettled([
      api.hubConnectionCapabilities(conn.id),
      api.hubModelSetStatus(conn.id),
      api.hubUpdateStatus(conn.id),
      api.hubSelfUpdateStatus(conn.id),
    ]);
    if (request !== generation.current || epoch !== recoveryEpoch()) return;
    const [nextCaps, nextModel, nextUpdate, nextSelfUpdate] = results;
    const resolvedCaps = nextCaps.status === 'fulfilled' ? nextCaps.value : undefined;
    const resolvedSelfUpdate = nextSelfUpdate.status === 'fulfilled' ? nextSelfUpdate.value.update : undefined;
    setCaps(resolvedCaps);
    setModel(nextModel.status === 'fulfilled' ? nextModel.value : undefined);
    setUpdate(nextUpdate.status === 'fulfilled' ? nextUpdate.value : undefined);
    if (resolvedSelfUpdate) {
      setSelfUpdate(resolvedSelfUpdate);
      setSelfUpdateError(undefined);
    }
    if (resolvedCaps || resolvedSelfUpdate) {
      onMetaLoadedRef.current?.(conn.id, {
        ...(resolvedCaps ? { caps: resolvedCaps } : {}),
        ...(resolvedSelfUpdate ? { selfUpdate: resolvedSelfUpdate } : {}),
      });
    }
    const failed = results.slice(0, 3).flatMap((result, index) =>
      result.status === 'rejected' ? [[tr('Capabilities'), tr('Model set'), tr('Update')][index]!] : [],
    );
    if (failed.length) {
      setError(tr('{items} unavailable. Other status panels remain usable; check Connector permissions and version.', { items: failed.join(', ') }));
    }
    setBusy(undefined);
  }, [conn.id, recovery.epoch, tr]);

  const handleRemoteSelfUpdateCheck = useCallback(async () => {
    if (selfUpdateBusy || !recovery.scope || recovery.epoch !== recoveryEpoch()) return;
    setSelfUpdateBusy('check');
    setSelfUpdateError(undefined);
    try {
      const res = await api.hubSelfUpdateCheck(conn.id, newCommandKey(), recovery.scope);
      setSelfUpdate(res.update);
      onMetaLoadedRef.current?.(conn.id, { selfUpdate: res.update });
    } catch (err) {
      setSelfUpdateError(err instanceof Error ? err.message : tr('Remote Connector update check failed'));
    } finally {
      setSelfUpdateBusy(undefined);
    }
  }, [conn.id, recovery.epoch, recovery.scope, selfUpdateBusy, tr]);

  const handleRemoteSelfUpdateApply = useCallback(async () => {
    if (selfUpdateBusy || !recovery.scope || recovery.epoch !== recoveryEpoch()) return;
    const ok = await confirmAction({
      title: tr('Update remote Connector “{name}”?', { name: envLabel(conn) }),
      description: tr('This pulls the latest commits on this Connector host, builds a new release, and restarts the remote Connector service.'),
      confirmLabel: tr('Update Connector'),
    });
    if (!ok || recovery.epoch !== recoveryEpoch()) return;
    setSelfUpdateBusy('apply');
    setSelfUpdateError(undefined);
    setShowSelfUpdateLogs(true);
    try {
      const res = await api.hubSelfUpdateApply(conn.id, newCommandKey(), recovery.scope);
      setSelfUpdate(res.update);
      onMetaLoadedRef.current?.(conn.id, { selfUpdate: res.update });
    } catch (err) {
      setSelfUpdateError(err instanceof Error ? err.message : tr('Remote Connector update failed'));
    } finally {
      setSelfUpdateBusy(undefined);
    }
  }, [conn, recovery.epoch, recovery.scope, selfUpdateBusy, tr]);

  const handleRemoteSelfUpdateRestart = useCallback(async (forceRestart = false) => {
    if (selfUpdateBusy || !recovery.scope || recovery.epoch !== recoveryEpoch()) return;
    const ok = await confirmAction({
      title: forceRestart
        ? tr('Force restart immediately?')
        : tr('Restart Connector “{name}”?', { name: envLabel(conn) }),
      description: forceRestart
        ? tr('Active sessions will be saved to the auto-resume ledger and resumed automatically after AgentOpsDeck restarts.')
        : tr('The server will wait for active (non-detached) agent runs to finish before restarting, and save any remaining sessions for automatic resume.'),
      confirmLabel: tr(forceRestart ? 'Force restart now' : 'Safe restart'),
    });
    if (!ok || recovery.epoch !== recoveryEpoch()) return;
    setSelfUpdateBusy('apply');
    setSelfUpdateError(undefined);
    setShowSelfUpdateLogs(true);
    try {
      const res = await api.hubSelfUpdateRestart(conn.id, newCommandKey(), recovery.scope, forceRestart ? { forceRestart: true } : {});
      setSelfUpdate(res.update);
      onMetaLoadedRef.current?.(conn.id, { selfUpdate: res.update });
    } catch (err) {
      setSelfUpdateError(err instanceof Error ? err.message : tr('Remote Connector restart failed'));
    } finally {
      setSelfUpdateBusy(undefined);
    }
  }, [conn, recovery.epoch, recovery.scope, selfUpdateBusy, tr]);

  const handleRemoteSelfUpdateSchedule = useCallback(async (policy: AodAutoUpdateSchedulePolicy) => {
    if (!recovery.scope || recovery.epoch !== recoveryEpoch()) return;
    const res = await api.hubSelfUpdateSchedule(conn.id, newCommandKey(), recovery.scope, policy);
    setSelfUpdate(res.update);
    onMetaLoadedRef.current?.(conn.id, { selfUpdate: res.update });
  }, [conn.id, recovery.epoch, recovery.scope]);

  async function runMaintenance(name: string, fn: () => Promise<any>) {
    if (pending.current || !recovery.scope || recovery.epoch !== recoveryEpoch()) return;
    pending.current = true;
    const request = ++generation.current;
    const scope = recovery.scope;
    const current = () => request === generation.current && scope === recoveryScope() && recovery.epoch === recoveryEpoch();
    setBusy(name);
    setError(undefined);
    try {
      if (['apply update', 'rollback update', 'reconcile model'].includes(name)
        && !await confirmAction({
          title: tr('Maintain “{name}”?', { name: envLabel(conn) }),
          description: tr('This changes this Connector only. An approved release and maintenance permission are required; an active run must not be interrupted.'),
          confirmLabel: tr('Confirm maintenance'),
        })) {
        return;
      }
      if (!current()) return;
      const result = await fn();
      if (!current()) return;
      if (name.includes('model')) setModel(result.status ?? result);
      else setUpdate(result);
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : `${name} failed`);
    } finally {
      pending.current = false;
      if (current()) setBusy(undefined);
    }
  }

  async function handleQuickPing() {
    if (!conn.connectorUrl || isReverse || pinging) return;
    setPinging(true);
    setPingResult(undefined);
    const started = performance.now();
    try {
      const res = await api.hubTestConnection({ connectorUrl: conn.connectorUrl });
      const latencyMs = Math.max(1, Math.round(performance.now() - started));
      if (currentIdentity.current === identity) {
        setPingResult(res.ok ? { ok: true, latencyMs } : { ok: false, ...(res.error ? { error: res.error } : {}) });
      }
    } catch (err) {
      if (currentIdentity.current === identity) {
        setPingResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (currentIdentity.current === identity) setPinging(false);
    }
  }

  async function handleRename() {
    const next = renameValue.trim();
    if (!next || next === envLabel(conn)) {
      setEditing(false);
      setRenameValue(envLabel(conn));
      return;
    }
    setSavingRename(true);
    try {
      await onRename(conn.id, next);
      setEditing(false);
    } finally {
      setSavingRename(false);
    }
  }

  async function handleDelete() {
    if (!await confirmAction({
      title: tr('Remove “{name}”?', { name: envLabel(conn) }),
      description: tr('Active remote sessions will become unavailable in this Hub. This does not delete them on the Connector.'),
      confirmLabel: tr('Remove'),
    })) return;
    if (currentIdentity.current !== identity || !recovery.scope || recovery.epoch !== recoveryEpoch()) return;
    setDeleting(true);
    try {
      await onDelete(conn.id);
    } finally {
      setDeleting(false);
    }
  }

  const protocol = caps ? negotiateConnectorProtocol(caps.protocol) : undefined;
  const host = caps?.host;
  const runtimes = caps?.runtimes ? Object.entries(caps.runtimes) : [];
  const selfUpdateActive = selfUpdate ? isAodSelfUpdateActivePhase(selfUpdate.phase) : false;
  const selfUpdatePrimary = Boolean(selfUpdate?.enabled && selfUpdate?.configured);
  const hasAnyUpdateAvailable = Boolean(
    selfUpdate?.hasNewReleaseTag
    || (typeof selfUpdate?.behindCount === 'number' && selfUpdate.behindCount > 0)
    || update?.state === 'available'
    || update?.restartRequired,
  );
  const usedMemBytes = host?.totalMemoryBytes !== undefined && host?.freeMemoryBytes !== undefined
    ? Math.max(0, host.totalMemoryBytes - host.freeMemoryBytes)
    : undefined;
  const memPct = usedMemBytes !== undefined && host?.totalMemoryBytes && host.totalMemoryBytes > 0
    ? Math.min(100, Math.max(0, (usedMemBytes / host.totalMemoryBytes) * 100))
    : undefined;

  const credentialBlock = (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        aria-label={tr('Maintenance credential')}
        className="h-8 max-w-[16rem] rounded-xl text-xs"
        type="password"
        placeholder={tr('Maintenance token (write-only)')}
        value={token}
        onChange={(e) => setToken(e.currentTarget.value)}
      />
      <Button
        type="button"
        size="sm"
        className="h-8 rounded-xl px-2.5 text-xs"
        disabled={!!busy || !token.trim()}
        onClick={() => void runMaintenance('save credential', async () => {
          const secret = token;
          setToken('');
          await api.hubSaveMaintenanceCredential(conn.id, { token: secret });
          return update ?? await api.hubUpdateStatus(conn.id);
        })}
      >
        {tr('Save credential')}
      </Button>
    </div>
  );

  const releaseBundleSection = (
    <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-white/80 p-3 text-xs dark:border-slate-700/70 dark:bg-slate-900/60">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-bold text-slate-800 dark:text-slate-100">{tr('Release bundle update')}</span>
        <span className="text-[0.7rem] text-slate-500 dark:text-slate-400">{formatConnectorUpdateStatus(update, locale)}</span>
      </div>
      {credentialBlock}
      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="h-8 rounded-xl px-2.5 text-xs"
          disabled={!!busy || controlRecovery.blocked(conn.id)}
          onClick={() => void runMaintenance('check update', () => controlRecovery.send({ connectionId: conn.id, operation: 'updateCheck' }))}
        >
          {tr('Check update')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="h-8 rounded-xl px-2.5 text-xs"
          disabled={!canApplyConnectorUpdate(!!busy || recovery.blocked(conn.id), update)}
          onClick={() => {
            const payload = update ? buildConnectorUpdateApplyPayload(update) : undefined;
            if (payload) void runMaintenance('apply update', () => recovery.send({ connectionId: conn.id, operation: 'apply' }, payload));
          }}
        >
          {tr('Apply approved update')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="h-8 rounded-xl px-2.5 text-xs"
          disabled={!canRollbackConnectorUpdate(!!busy || recovery.blocked(conn.id), update)}
          onClick={() => void runMaintenance('rollback update', () => recovery.send({ connectionId: conn.id, operation: 'rollback' }, {}))}
        >
          {tr('Rollback Connector')}
        </Button>
      </div>
    </div>
  );

  const selfUpdateCard = (
    <div className="rounded-xl border border-blue-200/80 bg-blue-50/45 p-3.5 text-xs dark:border-blue-500/30 dark:bg-blue-950/25">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <ArrowUpCircle size={15} className="text-blue-600 dark:text-blue-400" />
          <span className="text-xs font-black tracking-tight text-slate-900 dark:text-slate-100">
            {tr('Remote Connector self-update')}
          </span>
          {selfUpdate && (
            <Badge
              variant={selfUpdate.phase === 'failed' ? 'accent' : selfUpdateActive ? 'running' : selfUpdate.hasNewReleaseTag || selfUpdate.upToDate === false ? 'active' : 'muted'}
            >
              {selfUpdatePhaseText(selfUpdate.phase, tr)}
            </Badge>
          )}
          {selfUpdate?.hasNewReleaseTag && selfUpdate.latestTag && (
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[0.65rem] font-semibold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
              {tr('New release {tag}', { tag: selfUpdate.latestTag })}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-7 rounded-xl px-2.5 text-[0.7rem]"
            disabled={!!selfUpdateBusy || selfUpdateActive || !selfUpdate?.enabled}
            onClick={() => void handleRemoteSelfUpdateCheck()}
          >
            {selfUpdateBusy === 'check' ? <Loader2 size={11} className="animate-spin" /> : tr('Check remote update')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            className="h-7 rounded-xl px-2.5 text-[0.7rem]"
            disabled={!!selfUpdateBusy || selfUpdateActive || !selfUpdate?.enabled || !selfUpdate?.configured}
            onClick={() => void handleRemoteSelfUpdateApply()}
          >
            {selfUpdateBusy === 'apply' || selfUpdateActive ? <Loader2 size={11} className="animate-spin" /> : tr('Update Connector')}
          </Button>
          {selfUpdate?.hasRestartUnit && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-7 rounded-xl px-2.5 text-[0.7rem]"
              disabled={!!selfUpdateBusy || selfUpdateActive}
              onClick={() => void handleRemoteSelfUpdateRestart(false)}
            >
              {tr('Restart Connector')}
            </Button>
          )}
        </div>
      </div>

      {selfUpdate?.phase === 'draining' && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200/80 bg-amber-50/90 px-2.5 py-2 text-[0.72rem] text-amber-800 dark:border-amber-500/35 dark:bg-amber-950/45 dark:text-amber-200" role="status">
          <span className="inline-flex items-center gap-1.5">
            <Loader2 size={12} className="animate-spin" aria-hidden="true" />
            {tr('Waiting for {count} active agent run(s) to finish before restarting…', {
              count: selfUpdate.drainingActiveRuns ?? 1,
            })}
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-6 rounded-lg px-2 text-[0.68rem]"
            disabled={!!selfUpdateBusy}
            onClick={() => void handleRemoteSelfUpdateRestart(true)}
          >
            {tr('Force restart now')}
          </Button>
        </div>
      )}

      {selfUpdate ? (
        <>
          <div className="mt-2.5 grid gap-2 sm:grid-cols-3">
            <div className="rounded-lg border border-slate-200/75 bg-white/85 px-2.5 py-2 dark:border-slate-700/70 dark:bg-slate-900/70">
              <div className="text-[0.65rem] font-semibold text-slate-500 dark:text-slate-400">{tr('Current version')}</div>
              <div className="mt-0.5 font-mono text-[0.72rem] font-bold text-slate-800 dark:text-slate-100">
                {selfUpdate.currentTag ?? `v${selfUpdate.currentVersion}`} · {(selfUpdate.localCommit ?? selfUpdate.currentRevision ?? '—').slice(0, 7)}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200/75 bg-white/85 px-2.5 py-2 dark:border-slate-700/70 dark:bg-slate-900/70">
              <div className="text-[0.65rem] font-semibold text-slate-500 dark:text-slate-400">{tr('Remote latest')}</div>
              <div className="mt-0.5 font-mono text-[0.72rem] font-bold text-slate-800 dark:text-slate-100">
                {selfUpdate.latestTag ?? '—'} · {(selfUpdate.remoteCommit ?? '—').slice(0, 7)}
                {typeof selfUpdate.behindCount === 'number' && selfUpdate.behindCount > 0 ? ` (+${selfUpdate.behindCount})` : ''}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200/75 bg-white/85 px-2.5 py-2 dark:border-slate-700/70 dark:bg-slate-900/70">
              <div className="text-[0.65rem] font-semibold text-slate-500 dark:text-slate-400">{tr('Branch & restart')}</div>
              <div className="mt-0.5 font-mono text-[0.72rem] font-bold text-slate-800 dark:text-slate-100">
                {selfUpdate.remote}/{selfUpdate.branch} · {selfUpdate.hasRestartUnit ? tr('auto restart') : tr('manual restart')}
              </div>
            </div>
          </div>
          {(!selfUpdate.enabled || !selfUpdate.configured) && (
            <p className="mt-2 text-[0.68rem] text-slate-500 dark:text-slate-400">
              {selfUpdate.reason ?? tr('Remote self-update is not enabled on this Connector. Set AOD_SELF_UPDATE_ENABLED=true and AOD_SELF_UPDATE_REPO_DIR on the Connector host, and save a maintenance credential if required.')}
            </p>
          )}
          {selfUpdate.enabled && selfUpdate.configured && (
            <AutoUpdateScheduleControl
              schedule={selfUpdate.autoUpdateSchedule}
              disabled={selfUpdateActive || !!selfUpdateBusy}
              fieldPrefix={`conn-${conn.id}`}
              onSave={handleRemoteSelfUpdateSchedule}
            />
          )}
          {selfUpdate.error && (
            <p className="mt-2 rounded-lg bg-red-50 px-2.5 py-1.5 text-[0.7rem] text-red-700 dark:bg-red-950/40 dark:text-red-300">{selfUpdate.error}</p>
          )}
          {selfUpdate.logs.length > 0 && (
            <div className="mt-2">
              <button
                type="button"
                className="inline-flex items-center gap-1 text-[0.7rem] font-semibold text-blue-700 hover:underline dark:text-blue-400"
                onClick={() => setShowSelfUpdateLogs((v) => !v)}
              >
                <Terminal size={12} />
                {showSelfUpdateLogs ? tr('Hide update logs') : tr('Show update logs ({count})', { count: selfUpdate.logs.length })}
              </button>
              {showSelfUpdateLogs && (
                <pre className="mt-1.5 max-h-44 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[0.65rem] text-slate-100">
                  {selfUpdate.logs.join('\n')}
                </pre>
              )}
            </div>
          )}
        </>
      ) : (
        <p className="mt-1.5 text-[0.7rem] text-slate-500 dark:text-slate-400">
          {tr('Self-update status unavailable. Upgrade the remote Connector to a version that supports Hub-controlled self-update.')}
        </p>
      )}
      {selfUpdateError && (
        <p className="mt-2 rounded-lg bg-red-50 px-2.5 py-1.5 text-[0.7rem] text-red-700 dark:bg-red-950/40 dark:text-red-300">{selfUpdateError}</p>
      )}
    </div>
  );

  const tabs: { id: WorkbenchTab; label: string; icon: React.ReactNode; dot?: boolean }[] = [
    { id: 'overview', label: tr('Overview'), icon: <Server size={13} /> },
    { id: 'updates', label: tr('Updates'), icon: <ArrowUpCircle size={13} />, dot: hasAnyUpdateAvailable },
    { id: 'access', label: tr('Access'), icon: <KeyRound size={13} /> },
    { id: 'advanced', label: tr('Advanced'), icon: <SlidersHorizontal size={13} /> },
  ];

  return (
    <section
      aria-label={tr('Node details')}
      className="aod-node-workbench aod-cp-surface flex min-w-0 flex-col rounded-2xl border shadow-xs"
    >
      {/* Mobile back strip */}
      {onBackMobile ? (
        <div className="flex items-center border-b border-slate-200/70 px-3.5 py-2 dark:border-slate-700/70 lg:hidden">
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onBackMobile}>
            <ArrowLeft size={13} className="mr-1" />
            {tr('Back to nodes')}
          </Button>
        </div>
      ) : null}

      {/* Workbench Header */}
      <header className="space-y-2.5 border-b border-slate-200/75 p-4 dark:border-slate-700/75">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <span className={cn(
              'mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-xl',
              conn.status === 'degraded'
                ? 'bg-red-100 text-red-600 dark:bg-red-950/60 dark:text-red-300'
                : conn.status === 'disabled'
                  ? 'bg-slate-100 text-slate-400 dark:bg-slate-800 dark:text-slate-500'
                  : 'bg-emerald-100/80 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300',
            )}>
              {conn.status === 'degraded' ? <WifiOff size={17} /> : <Wifi size={17} />}
            </span>

            <div className="min-w-0 flex-1">
              {editing ? (
                <div className="flex min-w-0 items-center gap-1.5">
                  <Input
                    aria-label={tr('Rename {name}', { name: envLabel(conn) })}
                    className="h-8 max-w-xs rounded-xl text-sm font-bold"
                    value={renameValue}
                    autoFocus
                    onChange={(event) => setRenameValue(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (isPlainEnter(event)) void handleRename();
                      if (event.key === 'Escape') { setEditing(false); setRenameValue(envLabel(conn)); }
                    }}
                  />
                  <Button type="button" size="sm" className="h-8 rounded-xl px-2.5 text-xs" disabled={savingRename} onClick={() => void handleRename()}>
                    {savingRename ? <Loader2 size={12} className="animate-spin" /> : tr('Save')}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" className="h-8 rounded-xl px-2 text-xs" onClick={() => { setEditing(false); setRenameValue(envLabel(conn)); }}>
                    {tr('Cancel')}
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  <h4 className="truncate text-base font-black tracking-[-0.02em] text-slate-950 dark:text-slate-100">
                    {envLabel(conn)}
                  </h4>
                  <button
                    type="button"
                    className="grid h-6 w-6 place-items-center rounded-lg text-slate-400 transition hover:bg-blue-50 hover:text-blue-600 dark:hover:bg-blue-950/50 dark:hover:text-blue-300"
                    disabled={savingRename || deleting}
                    onClick={() => { setEditing(true); setRenameValue(envLabel(conn)); }}
                    aria-label={tr('Rename connection {name}', { name: envLabel(conn) })}
                    title={tr('Rename environment')}
                  >
                    <Pencil size={12} />
                  </button>
                  <Badge variant={badge.variant} className={cn('px-2 py-0.5 text-[0.62rem]', badge.className)}>
                    {tr(badge.labelKey)}
                  </Badge>
                  {isReverse && (
                    <Badge
                      variant="default"
                      className="inline-flex items-center gap-1 border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[0.6rem] text-indigo-700 dark:border-indigo-500/40 dark:bg-indigo-950/50 dark:text-indigo-300"
                      title={tr('Reverse Tunnel (Outbound NAT Traversal)')}
                    >
                      <ArrowLeftRight size={10} />
                      {tr('Reverse')}
                    </Badge>
                  )}
                  {poolRole === 'primary' && (
                    <Badge variant="running" className="inline-flex items-center gap-1 text-[0.6rem]" title={tr('Primary route in environment pool')}>
                      <Star size={10} />
                      {tr('Primary')}
                    </Badge>
                  )}
                  {poolRole === 'failover' && (
                    <Badge variant="muted" className="text-[0.6rem]" title={tr('Standby failover route in environment pool')}>
                      {tr('Failover')}
                    </Badge>
                  )}
                  {conn.hasCredential && (
                    <span
                      className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-1.5 py-0.5 text-[0.62rem] font-semibold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                      title={tr('Credential stored server-side')}
                    >
                      <Lock size={10} />
                    </span>
                  )}
                  <span
                    className="rounded-lg bg-slate-100 px-1.5 py-0.5 font-mono text-[0.62rem] font-bold text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                    title={tr('Connection health score')}
                  >
                    {healthScore}%
                  </span>
                </div>
              )}

              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <span className="truncate font-mono text-[0.72rem]">
                  {conn.kind === 'local' ? tr('local connector') : conn.connectorUrl ?? conn.id}
                </span>
                {conn.connectorUrl && (
                  <button
                    type="button"
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                    title={copiedUrl ? tr('Copied') : tr('Copy Connector URL')}
                    aria-label={tr('Copy Connector URL')}
                    onClick={() => {
                      void navigator.clipboard?.writeText(conn.connectorUrl!);
                      setCopiedUrl(true);
                      window.setTimeout(() => setCopiedUrl(false), 1600);
                    }}
                  >
                    {copiedUrl ? <Check size={11} className="text-emerald-600" /> : <Copy size={11} />}
                  </button>
                )}
                <span>·</span>
                <span className="truncate text-[0.7rem] font-semibold text-blue-700 dark:text-blue-400">
                  {tr('Owner ·')} {ownerLabel(conn, users)}
                </span>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {conn.kind === 'remote' && conn.connectorUrl && !isReverse && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-8 rounded-xl px-2.5 text-xs"
                disabled={pinging || deleting}
                onClick={() => void handleQuickPing()}
                aria-label={tr('Test connection {name}', { name: envLabel(conn) })}
                title={tr('Test connectivity')}
              >
                {pinging ? <Loader2 size={12} className="mr-1 animate-spin" /> : <Activity size={12} className="mr-1" />}
                {tr('Test')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-8 rounded-xl px-2.5 text-xs"
              disabled={!!busy}
              onClick={() => void refreshStatus()}
            >
              {busy === 'refresh' ? <Loader2 size={12} className="mr-1 animate-spin" /> : <RefreshCcw size={12} className="mr-1" />}
              {tr('Refresh status')}
            </Button>
          </div>
        </div>

        {pingResult && (
          <div
            role="status"
            className={cn(
              'flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-xs',
              pingResult.ok
                ? 'border-emerald-200 bg-emerald-50/80 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-950/40 dark:text-emerald-300'
                : 'border-red-200 bg-red-50/80 text-red-700 dark:border-red-500/30 dark:bg-red-950/40 dark:text-red-300',
            )}
          >
            <span>
              {pingResult.ok
                ? tr('Reachable ({ms} ms)', { ms: pingResult.latencyMs ?? 1 })
                : tr('Test failed: {reason}', { reason: pingResult.error ?? tr('unknown error') })}
            </span>
            <button type="button" className="opacity-70 hover:opacity-100" aria-label={tr('Close')} onClick={() => setPingResult(undefined)}>
              <X size={12} />
            </button>
          </div>
        )}

        {/* Segmented Sub-Tabs */}
        <div
          className="aod-cp-tabs inline-flex w-full flex-wrap items-center gap-1 rounded-xl p-1 sm:w-auto"
          role="tablist"
          aria-label={tr('Node details')}
        >
          {tabs.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(item.id)}
                className={cn(
                  'inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold transition sm:flex-none',
                  active
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 hover:bg-white/80 hover:text-blue-700 dark:text-slate-300 dark:hover:bg-slate-800/80 dark:hover:text-blue-300',
                )}
              >
                {item.icon}
                <span>{item.label}</span>
                {item.dot && (
                  <span
                    className={cn('h-1.5 w-1.5 rounded-full', active ? 'bg-amber-200' : 'bg-amber-500')}
                    title={tr('Update available')}
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })}
        </div>
      </header>

      {/* Active error / restart banners visible across tabs */}
      {(error || update?.restartRequired || ('error' in conn && conn.error)) && (
        <div className="space-y-2 border-b border-slate-200/70 px-4 py-3 dark:border-slate-700/70">
          {'error' in conn && conn.error && (
            <p role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50/85 px-3 py-2 text-xs font-medium text-red-700 dark:border-red-500/35 dark:bg-red-950/40 dark:text-red-300">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span className="break-words">{String(conn.error)}</span>
            </p>
          )}
          {update?.restartRequired && (
            <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/35 dark:bg-amber-950/40 dark:text-amber-200">
              {tr('Release installed; restart and business readiness are not verified. A node supervisor must finish maintenance.')}
            </p>
          )}
          {error && (
            <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 dark:border-red-500/35 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </p>
          )}
        </div>
      )}

      {/* Tab Content */}
      <div className="min-w-0 flex-1 space-y-4 p-4">
        {tab === 'overview' && (
          <div className="space-y-4">
            {/* Local Terminal Toggle */}
            {conn.kind === 'local' && terminalAccess?.canToggle && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-200/80 bg-blue-50/50 px-3.5 py-2.5 dark:border-blue-500/30 dark:bg-blue-950/30">
                <div>
                  <div className="text-xs font-bold text-slate-800 dark:text-slate-100">{tr('Connector terminal access')}</div>
                  <div className="text-[0.68rem] text-slate-500 dark:text-slate-400">
                    {terminalAccess.enabled
                      ? tr('Local shell access is enabled for this Connector.')
                      : tr('Enable local shell access directly from the UI without editing env config.')}
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant={terminalAccess.enabled ? 'secondary' : 'primary'}
                  className="h-7 rounded-xl px-2.5 text-[0.7rem]"
                  disabled={terminalBusy}
                  onClick={() => void toggleLocalTerminal()}
                >
                  {terminalBusy ? tr('Saving…') : terminalAccess.enabled ? tr('Disable terminal') : tr('Enable terminal')}
                </Button>
                {terminalError && <div className="w-full text-[0.68rem] text-red-600 dark:text-red-400">{terminalError}</div>}
              </div>
            )}

            {/* Host Hardware Telemetry */}
            {host && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[0.68rem] font-black uppercase tracking-[0.12em] text-slate-500 dark:text-slate-400">
                    <Server size={12} /> {tr('Remote Connector info')}
                  </span>
                  {host.hostname && <span className="font-mono text-[0.7rem] text-slate-500 dark:text-slate-400">{host.hostname}</span>}
                </div>
                <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
                  <div className="rounded-xl border border-slate-200/75 bg-slate-50/75 p-2.5 dark:border-slate-700/70 dark:bg-slate-800/50">
                    <div className="text-[0.65rem] font-semibold text-slate-500 dark:text-slate-400">{tr('System')}</div>
                    <div className="mt-0.5 truncate font-mono text-xs font-bold text-slate-800 dark:text-slate-100">
                      {host.platform} / {host.arch}{host.release ? ` (${host.release.split('-')[0]})` : ''}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-200/75 bg-slate-50/75 p-2.5 dark:border-slate-700/70 dark:bg-slate-800/50">
                    <div className="text-[0.65rem] font-semibold text-slate-500 dark:text-slate-400">{tr('Node & uptime')}</div>
                    <div className="mt-0.5 truncate font-mono text-xs font-bold text-slate-800 dark:text-slate-100">
                      {host.nodeVersion} · {formatUptimeCompact(host.uptimeSec)}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-200/75 bg-slate-50/75 p-2.5 dark:border-slate-700/70 dark:bg-slate-800/50">
                    <div className="inline-flex items-center gap-1 text-[0.65rem] font-semibold text-slate-500 dark:text-slate-400">
                      <Cpu size={11} /> {tr('CPU cores')}
                    </div>
                    <div className="mt-0.5 font-mono text-xs font-bold text-slate-800 dark:text-slate-100">{host.cpus ?? '—'}</div>
                  </div>
                  <div className="rounded-xl border border-slate-200/75 bg-slate-50/75 p-2.5 dark:border-slate-700/70 dark:bg-slate-800/50">
                    <div className="flex items-center justify-between gap-1 text-[0.65rem] font-semibold text-slate-500 dark:text-slate-400">
                      <span className="inline-flex items-center gap-1"><HardDrive size={11} /> {tr('Memory')}</span>
                      {memPct !== undefined && <span className="font-mono font-bold text-slate-700 dark:text-slate-200">{Math.round(memPct)}%</span>}
                    </div>
                    <div className="mt-0.5 font-mono text-xs font-bold text-slate-800 dark:text-slate-100">
                      {usedMemBytes !== undefined && host.totalMemoryBytes !== undefined
                        ? `${formatBytesCompact(usedMemBytes)} / ${formatBytesCompact(host.totalMemoryBytes)}`
                        : '—'}
                    </div>
                    {memPct !== undefined && (
                      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-200/80 dark:bg-slate-700">
                        <div
                          className={cn(
                            'h-full rounded-full transition-all',
                            memPct > 85 ? 'bg-amber-500' : 'bg-emerald-500',
                          )}
                          style={{ width: `${Math.max(4, memPct)}%` }}
                        />
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Agent Runtimes */}
            {runtimes.length > 0 && (
              <div className="space-y-2">
                <p className="text-[0.68rem] font-black uppercase tracking-[0.12em] text-slate-500 dark:text-slate-400">
                  {tr('Agent Runtimes')}
                </p>
                <div className="flex flex-wrap gap-2">
                  {runtimes.map(([runtimeId, rt]) => (
                    <span
                      key={runtimeId}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-xs font-bold',
                        rt.ready
                          ? 'border-emerald-200 bg-emerald-50/80 text-emerald-700 dark:border-emerald-500/35 dark:bg-emerald-950/40 dark:text-emerald-300'
                          : rt.enabled
                            ? 'border-amber-200 bg-amber-50/80 text-amber-700 dark:border-amber-500/35 dark:bg-amber-950/40 dark:text-amber-300'
                            : 'border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-400',
                      )}
                    >
                      <span className={cn(
                        'h-2 w-2 rounded-full',
                        rt.ready ? 'bg-emerald-500' : rt.enabled ? 'bg-amber-500' : 'bg-slate-400',
                      )} />
                      <span>{runtimeId}</span>
                      <span className="font-normal opacity-80">· {rt.ready ? tr('ready') : rt.enabled ? tr('degraded') : tr('disabled')}</span>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Version & Protocol Compatibility */}
            <div className="rounded-xl border border-slate-200/75 bg-slate-50/70 p-3 text-xs dark:border-slate-700/70 dark:bg-slate-800/45">
              <div className="grid gap-2 sm:grid-cols-3">
                <div>
                  <div className="text-[0.65rem] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">{tr('Connector')}</div>
                  <div className="mt-0.5 font-mono text-xs font-semibold text-slate-800 dark:text-slate-100">
                    {caps ? `${caps.connector.version} · ${(caps.connector.build?.revision ?? caps.connector.revision ?? 'unknown').slice(0, 12)}${caps.connector.build?.dirty ? ' · dirty' : ''}` : tr('not loaded')}
                  </div>
                </div>
                <div>
                  <div className="text-[0.65rem] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">{tr('Kind')}</div>
                  <div className="mt-0.5 font-semibold text-slate-800 dark:text-slate-100">{conn.kind}</div>
                </div>
                <div>
                  <div className="text-[0.65rem] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">{tr('Env ID')}</div>
                  <div className="mt-0.5 truncate font-mono text-xs text-slate-800 dark:text-slate-100">{conn.environmentId ?? conn.id}</div>
                </div>
              </div>
              <p className="mt-2.5 break-words border-t border-slate-200/70 pt-2 text-[0.72rem] text-slate-600 dark:border-slate-700/70 dark:text-slate-300" data-connector-compatibility>
                Hub {AGENTOPSDECK_VERSION} · {AGENTOPSDECK_BUILD.revision.slice(0, 12)}{AGENTOPSDECK_BUILD.dirty ? ` · ${tr('dirty')}` : ''} · {tr('Protocol')} {CONNECTOR_PROTOCOL.min}–{CONNECTOR_PROTOCOL.max}
                {caps ? (
                  <>
                    {' · '}
                    {protocol ? tr('Compatible · protocol {version}', { version: protocol }) : tr('Incompatible protocol · update required')}
                    {!caps.protocol ? ` · ${tr('Legacy v1 compatibility')}` : ''}
                  </>
                ) : null}
              </p>
              <p className="mt-1 text-[0.68rem] text-slate-500 dark:text-slate-400">
                {tr('Product versions identify releases. Protocol ranges determine compatibility; optional features require Connector capabilities.')}
              </p>
            </div>

            {/* Quick Navigation Cards */}
            <div className="grid gap-2.5 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setTab('updates')}
                className={cn(
                  'flex items-center justify-between gap-2 rounded-xl border p-3 text-left transition',
                  hasAnyUpdateAvailable
                    ? 'border-amber-300/90 bg-amber-50/75 hover:bg-amber-50 dark:border-amber-500/40 dark:bg-amber-950/35'
                    : 'border-slate-200/80 bg-white/80 hover:border-blue-300 dark:border-slate-700/70 dark:bg-slate-800/60',
                )}
              >
                <div className="min-w-0">
                  <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                    {hasAnyUpdateAvailable ? tr('Update available') : tr('Updates')}
                  </div>
                  <div className="mt-0.5 truncate text-[0.68rem] text-slate-500 dark:text-slate-400">
                    {selfUpdate?.latestTag
                      ? `${selfUpdate.currentTag ?? `v${selfUpdate.currentVersion}`} → ${selfUpdate.latestTag}`
                      : formatConnectorUpdateStatus(update, locale)}
                  </div>
                </div>
                <ChevronRight size={15} className="shrink-0 text-slate-400" />
              </button>

              <button
                type="button"
                onClick={() => setTab('access')}
                className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-white/80 p-3 text-left transition hover:border-blue-300 dark:border-slate-700/70 dark:bg-slate-800/60"
              >
                <div className="min-w-0">
                  <div className="text-xs font-bold text-slate-900 dark:text-slate-100">{tr('Configure member execution')}</div>
                  <div className="mt-0.5 truncate text-[0.68rem] text-slate-500 dark:text-slate-400">
                    {tr('Owner ·')} {ownerLabel(conn, users)} ({conn.ownerUserId ?? 'default'})
                  </div>
                </div>
                <ChevronRight size={15} className="shrink-0 text-slate-400" />
              </button>
            </div>
          </div>
        )}

        {tab === 'updates' && (
          <div className="space-y-4">
            {selfUpdatePrimary ? (
              <>
                {selfUpdateCard}
                <details
                  open={update?.state === 'available' || update?.restartRequired === true}
                  className="rounded-xl border border-slate-200/80 bg-slate-50/60 p-3 dark:border-slate-700/70 dark:bg-slate-800/40"
                >
                  <summary className="cursor-pointer text-xs font-bold text-slate-600 dark:text-slate-300">
                    {tr('Other maintenance channels')}
                  </summary>
                  <div className="mt-3 space-y-3">
                    {releaseBundleSection}
                    {conn.kind === 'remote' && (
                      <LifecycleControls
                        key={JSON.stringify([recovery.scope, recovery.epoch, conn.id, conn.updatedAt])}
                        connectionId={conn.id}
                        recovery={lifecycleRecovery}
                      />
                    )}
                  </div>
                </details>
              </>
            ) : (
              <>
                {update?.supported ? releaseBundleSection : selfUpdateCard}
                <details
                  open={update?.state === 'available' || update?.restartRequired === true}
                  className="rounded-xl border border-slate-200/80 bg-slate-50/60 p-3 dark:border-slate-700/70 dark:bg-slate-800/40"
                >
                  <summary className="cursor-pointer text-xs font-bold text-slate-600 dark:text-slate-300">
                    {tr('Other maintenance channels')}
                  </summary>
                  <div className="mt-3 space-y-3">
                    {update?.supported ? selfUpdateCard : releaseBundleSection}
                    {conn.kind === 'remote' && (
                      <LifecycleControls
                        key={JSON.stringify([recovery.scope, recovery.epoch, conn.id, conn.updatedAt])}
                        connectionId={conn.id}
                        recovery={lifecycleRecovery}
                      />
                    )}
                  </div>
                </details>
              </>
            )}
            <Suspense fallback={null}>
              <RuntimeCliUpdatesCard connectionId={conn.id} />
            </Suspense>
          </div>
        )}

        {tab === 'access' && (
          <div className="space-y-4">
            <EnvironmentExecutionSettings key={JSON.stringify([recovery.scope, conn.id])} connectionId={conn.id} />
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-slate-50/75 px-3.5 py-3 dark:border-slate-700/70 dark:bg-slate-800/50">
              <div className="flex items-center gap-2.5">
                <ShieldCheck size={16} className="shrink-0 text-blue-600 dark:text-blue-400" />
                <div>
                  <p className="text-xs font-bold text-slate-900 dark:text-slate-100">{tr('Manage Hub users, roles & login keys')}</p>
                  <p className="text-[0.7rem] text-slate-500 dark:text-slate-400">
                    {tr('Hub users, login keys, roles & node grants')}
                  </p>
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-8 rounded-xl text-xs"
                onClick={() => { window.location.hash = '#/tab/gateway/access'; }}
              >
                {tr('Open Access & Security')}
              </Button>
            </div>
          </div>
        )}

        {tab === 'advanced' && (
          <div className="space-y-4">
            {/* Admission Maintenance */}
            <AdmissionMaintenanceControls key={JSON.stringify([recovery.scope, conn.id])} connectionId={conn.id} recovery={recovery} />

            {/* Model Set Reconciliation */}
            <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 text-xs dark:border-slate-700/70 dark:bg-slate-800/50">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-bold text-slate-900 dark:text-slate-100">{tr('Model set reconciliation')}</p>
                  <p className="mt-0.5 text-[0.7rem] text-slate-500 dark:text-slate-400">{formatModelSetStatus(model, locale)}</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-8 rounded-xl px-2.5 text-xs"
                  disabled={!!busy || controlRecovery.blocked(conn.id)}
                  onClick={() => void runMaintenance('reconcile model', () => controlRecovery.send({ connectionId: conn.id, operation: 'reconcile' }))}
                >
                  {tr('Reconcile model set')}
                </Button>
              </div>
              <div className="border-t border-slate-200/70 pt-2.5 dark:border-slate-700/70">
                {credentialBlock}
              </div>
            </div>

            {/* AHP Chat when enabled */}
            {conn.status !== 'disabled' && <AhpChat key={identity} connectionId={conn.id} />}

            {/* Danger Zone */}
            {conn.kind === 'remote' && (
              <div className="aod-danger-zone rounded-xl border border-red-200/90 bg-red-50/60 p-3.5 dark:border-red-500/35 dark:bg-red-950/25">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-black uppercase tracking-wide text-red-700 dark:text-red-300">{tr('Danger zone')}</p>
                    <p className="mt-0.5 text-xs text-red-700/85 dark:text-red-300/85">
                      {tr('Active remote sessions will become unavailable in this Hub. This does not delete them on the Connector.')}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-8 shrink-0 rounded-xl border-red-300 bg-white text-xs font-bold text-red-700 hover:bg-red-50 dark:border-red-500/40 dark:bg-red-950/60 dark:text-red-300 dark:hover:bg-red-900/60"
                    disabled={deleting}
                    aria-label={tr('Delete connection {name}', { name: envLabel(conn) })}
                    onClick={() => void handleDelete()}
                  >
                    {deleting ? <Loader2 size={12} className="mr-1 animate-spin" /> : <Trash2 size={12} className="mr-1" />}
                    {tr('Remove remote connector')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
