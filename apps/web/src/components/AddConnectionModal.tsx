/**
 * AddConnectionModal — Mode-isolated modal wizard for registering remote Connectors
 * (Direct HTTP/S, Reverse Tunnel, or Ephemeral Docker + Codex Sandbox).
 *
 * Security contract:
 * - Bearer tokens are accepted only via an uncontrolled ref-backed input field.
 * - Tokens are sent once to the server vault on create/test and immediately
 *   cleared from ref and DOM input before async calls resolve and on unmount.
 * - No token is ever stored in React state, localStorage, sessionStorage, or DOM.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeftRight, Box, Check, Copy, Globe, Loader2, Plus, X } from 'lucide-react';
import { api, type HubConnection, type HubConnectionTestResult } from '../api';
import { isPlainEnter } from '../lib/ime';
import { useI18n } from '../lib/i18n';
import { cn } from '../lib/cn';
import {
  buildDockerSandboxBlueprint,
  buildReverseConnectCommand,
  buildReverseConnectorUri,
  DOCKER_SANDBOX_COMMON_SECRET_KEYS,
  DOCKER_SANDBOX_PRESETS,
  type ConnectorTunnelMode,
  type DockerSandboxArtifactTab,
  type DockerSandboxNetworkMode,
  type DockerSandboxProfileId,
  type DockerSandboxRuntimeId,
  type HubDockerSandboxInstance,
} from '../lib/connector-architecture';
import { Button } from './ui/button';
import { Input } from './ui/input';

type TestState =
  | { phase: 'idle' }
  | { phase: 'testing' }
  | { phase: 'done'; result: HubConnectionTestResult };

export function AddConnectionModal({
  initialTunnelMode = 'direct',
  onSave,
  onCancel,
  onSandboxLaunched,
}: {
  initialTunnelMode?: ConnectorTunnelMode;
  onSave: (conn: HubConnection) => void;
  onCancel: () => void;
  onSandboxLaunched?: (sandbox: HubDockerSandboxInstance, conn?: HubConnection) => void;
}) {
  const { t: tr } = useI18n();
  const [tunnelMode, setTunnelMode] = useState<ConnectorTunnelMode>(initialTunnelMode);
  const [label, setLabel] = useState('');
  const [connectorUrl, setConnectorUrl] = useState('');
  const [environmentLabel, setEnvironmentLabel] = useState('');
  const [environmentId, setEnvironmentId] = useState('');
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedCompose, setCopiedCompose] = useState(false);
  const [copiedDockerfile, setCopiedDockerfile] = useState(false);
  const [sandboxProfile, setSandboxProfile] = useState<DockerSandboxProfileId>('isolated-test');
  const [sandboxCpu, setSandboxCpu] = useState<number>(1);
  const [sandboxMemoryMb, setSandboxMemoryMb] = useState<number>(2048);
  const [sandboxTmpfsMb, setSandboxTmpfsMb] = useState<number>(1024);
  const [sandboxPidsLimit, setSandboxPidsLimit] = useState<number>(256);
  const [sandboxTtlMinutes, setSandboxTtlMinutes] = useState<number>(60);
  const [sandboxNetworkMode, setSandboxNetworkMode] = useState<DockerSandboxNetworkMode>('bridge');
  const [sandboxReadOnly, setSandboxReadOnly] = useState(false);
  const [sandboxRuntimes, setSandboxRuntimes] = useState<DockerSandboxRuntimeId[]>(['codex']);
  const [sandboxSecretKeys, setSandboxSecretKeys] = useState<string[]>(['OPENAI_API_KEY']);
  const [customSecretKey, setCustomSecretKey] = useState('');
  const [sandboxArtifactTab, setSandboxArtifactTab] = useState<DockerSandboxArtifactTab>('run');
  const [launchingSandbox, setLaunchingSandbox] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testState, setTestState] = useState<TestState>({ phase: 'idle' });
  const [formError, setFormError] = useState<string>();

  // Write-only token ref — never stored in React state or web storage.
  const tokenRef = useRef('');
  const tokenInputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      tokenRef.current = '';
      if (tokenInputRef.current) tokenInputRef.current.value = '';
      if (previous?.isConnected) previous.focus();
    };
  }, [onCancel]);

  const reverseUri = useMemo(
    () => buildReverseConnectorUri(environmentId || environmentLabel || 'prod', label || 'edge-node'),
    [environmentId, environmentLabel, label],
  );
  const reverseCommand = useMemo(
    () => buildReverseConnectCommand({
      hubUrl: typeof window !== 'undefined' ? window.location.origin : 'https://hub.example.com',
      environmentId: environmentId || environmentLabel || 'prod',
      environmentLabel: environmentLabel || undefined,
      nodeLabel: label || undefined,
    }),
    [environmentId, environmentLabel, label],
  );
  const dockerBlueprint = useMemo(
    () => buildDockerSandboxBlueprint({
      hubUrl: typeof window !== 'undefined' ? window.location.origin : 'https://hub.example.com',
      environmentId: environmentId || environmentLabel || 'sandbox',
      nodeLabel: label || sandboxProfile,
      profileId: sandboxProfile,
      cpuLimit: sandboxCpu,
      memoryLimitMb: sandboxMemoryMb,
      workspaceTmpfsMb: sandboxTmpfsMb,
      pidsLimit: sandboxPidsLimit,
      ttlMinutes: sandboxTtlMinutes,
      networkMode: sandboxNetworkMode,
      readOnlyRootfs: sandboxReadOnly || sandboxProfile === 'airgapped-review',
      runtimes: sandboxRuntimes,
      secretEnvKeys: sandboxSecretKeys,
    }),
    [
      environmentId,
      environmentLabel,
      label,
      sandboxProfile,
      sandboxCpu,
      sandboxMemoryMb,
      sandboxTmpfsMb,
      sandboxPidsLimit,
      sandboxTtlMinutes,
      sandboxNetworkMode,
      sandboxReadOnly,
      sandboxRuntimes,
      sandboxSecretKeys,
    ],
  );

  useEffect(() => {
    if (tunnelMode === 'reverse') {
      setConnectorUrl(reverseUri);
    } else if (tunnelMode === 'docker-sandbox') {
      setConnectorUrl(dockerBlueprint.connectorUri);
    } else if (connectorUrl.startsWith('reverse://')) {
      setConnectorUrl('');
    }
    setTestState({ phase: 'idle' });
    setFormError(undefined);
  }, [tunnelMode, reverseUri, dockerBlueprint.connectorUri]);

  function applySandboxPreset(presetId: DockerSandboxProfileId) {
    const preset = DOCKER_SANDBOX_PRESETS.find((item) => item.id === presetId) ?? DOCKER_SANDBOX_PRESETS[0]!;
    setSandboxProfile(preset.id);
    setSandboxCpu(preset.cpuLimit);
    setSandboxMemoryMb(preset.memoryLimitMb);
    setSandboxTmpfsMb(preset.workspaceTmpfsMb);
    setSandboxPidsLimit(preset.pidsLimit);
    setSandboxTtlMinutes(preset.ttlMinutes);
    setSandboxNetworkMode(preset.networkMode);
    setSandboxReadOnly(preset.readOnlyRootfs);
    setSandboxRuntimes([...preset.runtimes]);
    setSandboxSecretKeys([...preset.secretEnvKeys]);
  }

  async function handleLaunchDockerSandbox() {
    setFormError(undefined);
    setLaunchingSandbox(true);
    try {
      const res = await api.hubCreateDockerSandbox({
        name: label.trim() || `${sandboxProfile}-sandbox`,
        profileId: sandboxProfile,
        cpuLimit: sandboxCpu,
        memoryLimitMb: sandboxMemoryMb,
        workspaceTmpfsMb: sandboxTmpfsMb,
        pidsLimit: sandboxPidsLimit,
        ttlMinutes: sandboxTtlMinutes,
        networkMode: sandboxNetworkMode,
        readOnlyRootfs: sandboxReadOnly || sandboxProfile === 'airgapped-review',
        runtimes: sandboxRuntimes,
        secretEnvKeys: sandboxSecretKeys,
        hubUrl: typeof window !== 'undefined' ? window.location.origin : 'https://hub.example.com',
        environmentId: environmentId.trim() || `docker-${sandboxProfile}`,
        environmentLabel: environmentLabel.trim() || label.trim() || `Docker Sandbox (${sandboxProfile})`,
      });
      if (onSandboxLaunched) {
        onSandboxLaunched(res.sandbox, res.connection);
      } else if (res.connection) {
        onSave(res.connection);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setLaunchingSandbox(false);
    }
  }

  async function handleTest() {
    const url = connectorUrl.trim();
    if (!url) { setFormError(tr('Connector URL is required to test.')); return; }
    if (url.startsWith('reverse://')) {
      setFormError(tr('Reverse tunnel URIs connect outbound from the remote node; add the connection first, then run the reverse CLI command on the node.'));
      return;
    }
    setFormError(undefined);
    setTestState({ phase: 'testing' });
    const token = tokenRef.current;
    try {
      const payload: { connectorUrl: string; token?: string } = { connectorUrl: url };
      if (token) payload.token = token;
      const result = await api.hubTestConnection(payload);
      setTestState({ phase: 'done', result });
    } catch (err) {
      setTestState({ phase: 'done', result: { ok: false, connectorUrl: url, error: err instanceof Error ? err.message : String(err), updatedAt: Date.now() } });
    }
  }

  async function handleSave() {
    const url = connectorUrl.trim();
    if (!url) { setFormError(tr('Connector URL is required.')); return; }
    setFormError(undefined);
    setSaving(true);
    const token = tokenRef.current;
    tokenRef.current = '';
    if (tokenInputRef.current) tokenInputRef.current.value = '';
    try {
      const payload: Parameters<typeof api.hubCreateConnection>[0] = { connectorUrl: url };
      if (label.trim()) payload.label = label.trim();
      if (token) payload.token = token;
      if (environmentId.trim()) payload.environmentId = environmentId.trim();
      if (environmentLabel.trim()) payload.environmentLabel = environmentLabel.trim();
      const { connection } = await api.hubCreateConnection(payload);
      onSave(connection);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  const modeCards: { id: ConnectorTunnelMode; title: string; subtitle: string; icon: React.ReactNode; activeClass: string }[] = [
    {
      id: 'direct',
      title: tr('Direct HTTP/S'),
      subtitle: tr('Hub connects to a reachable Connector URL'),
      icon: <Globe size={15} />,
      activeClass: 'border-blue-500 bg-blue-50/90 text-blue-900 ring-1 ring-blue-500/30 dark:border-blue-400 dark:bg-blue-950/50 dark:text-blue-200',
    },
    {
      id: 'reverse',
      title: tr('Reverse Tunnel'),
      subtitle: tr('Remote node dials out over WebSocket (NAT)'),
      icon: <ArrowLeftRight size={15} />,
      activeClass: 'border-indigo-500 bg-indigo-50/90 text-indigo-900 ring-1 ring-indigo-500/30 dark:border-indigo-400 dark:bg-indigo-950/50 dark:text-indigo-200',
    },
    {
      id: 'docker-sandbox',
      title: tr('Docker Sandbox'),
      subtitle: tr('Isolated ephemeral container + Codex runtime'),
      icon: <Box size={15} />,
      activeClass: 'border-emerald-500 bg-emerald-50/90 text-emerald-900 ring-1 ring-emerald-500/30 dark:border-emerald-400 dark:bg-emerald-950/50 dark:text-emerald-200',
    },
  ];

  const modal = (
    <div
      className="aod-cp-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-3 backdrop-blur-xs sm:p-5"
      onClick={(event) => { if (event.target === event.currentTarget) onCancel(); }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={tr('Add remote connector')}
        tabIndex={-1}
        className="aod-cp-modal aod-add-connector-box flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-2xl outline-none dark:border-slate-700/80 dark:bg-slate-900"
      >
        <div className="flex items-center justify-between gap-3 border-b border-slate-200/75 px-5 py-3.5 dark:border-slate-700/75">
          <div>
            <p className="text-[0.65rem] font-black uppercase tracking-[0.16em] text-blue-600 dark:text-blue-400">{tr('Hub Connections')}</p>
            <h3 className="text-base font-black tracking-[-0.02em] text-slate-950 dark:text-slate-100">{tr('Add remote connector')}</h3>
          </div>
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-xl text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            onClick={onCancel}
            aria-label={tr('Cancel')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="grid gap-2 sm:grid-cols-3" role="tablist" aria-label={tr('Connection mode')}>
            {modeCards.map((card) => {
              const selected = tunnelMode === card.id;
              return (
                <button
                  key={card.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setTunnelMode(card.id)}
                  className={cn(
                    'flex flex-col items-start gap-1 rounded-xl border p-2.5 text-left transition',
                    selected
                      ? card.activeClass
                      : 'border-slate-200/80 bg-slate-50/70 text-slate-700 hover:border-slate-300 hover:bg-white dark:border-slate-700/70 dark:bg-slate-800/60 dark:text-slate-300 dark:hover:bg-slate-800',
                  )}
                >
                  <span className="inline-flex items-center gap-1.5 text-xs font-black">
                    {card.icon}
                    <span>{card.title}</span>
                  </span>
                  <span className="text-[0.68rem] leading-snug opacity-80">{card.subtitle}</span>
                </button>
              );
            })}
          </div>

          {tunnelMode === 'direct' && (
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-url">
                  {tr('Connector URL')} <span className="text-red-500">*</span>
                </label>
                <Input
                  id="hc-url"
                  type="url"
                  placeholder="https://my-connector.example.com"
                  value={connectorUrl}
                  onChange={(e) => setConnectorUrl(e.currentTarget.value)}
                  onKeyDown={(e) => { if (isPlainEnter(e) && !saving && connectorUrl.trim()) void handleSave(); }}
                  className="h-9 rounded-xl font-mono text-sm"
                  autoComplete="off"
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-label">{tr('Label')}</label>
                  <Input id="hc-label" placeholder={tr('Production connector')} value={label} onChange={(e) => setLabel(e.currentTarget.value)} className="h-9 rounded-xl text-sm" />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-env-label">{tr('Environment label')}</label>
                  <Input id="hc-env-label" placeholder={tr('Production')} value={environmentLabel} onChange={(e) => setEnvironmentLabel(e.currentTarget.value)} className="h-9 rounded-xl text-sm" />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-env-id">{tr('Environment ID')}</label>
                  <Input id="hc-env-id" placeholder="prod" value={environmentId} onChange={(e) => setEnvironmentId(e.currentTarget.value)} className="h-9 rounded-xl font-mono text-sm" />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-token">
                  {tr('Bearer token')}
                  <span className="ml-2 text-[0.65rem] font-normal text-slate-400">{tr('(sent once to server vault — not stored or displayed after submit)')}</span>
                </label>
                <Input
                  id="hc-token"
                  ref={tokenInputRef}
                  type="password"
                  placeholder={tr('Optional')}
                  autoComplete="new-password"
                  onChange={(e) => { tokenRef.current = e.currentTarget.value; }}
                  className="h-9 rounded-xl text-sm"
                />
              </div>
            </div>
          )}

          {tunnelMode === 'reverse' && (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-label">{tr('Label')}</label>
                  <Input id="hc-label" placeholder={tr('Production connector')} value={label} onChange={(e) => setLabel(e.currentTarget.value)} className="h-9 rounded-xl text-sm" />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-env-label">{tr('Environment label')}</label>
                  <Input id="hc-env-label" placeholder={tr('Production')} value={environmentLabel} onChange={(e) => setEnvironmentLabel(e.currentTarget.value)} className="h-9 rounded-xl text-sm" />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-env-id">{tr('Environment ID')}</label>
                  <Input id="hc-env-id" placeholder="prod" value={environmentId} onChange={(e) => setEnvironmentId(e.currentTarget.value)} className="h-9 rounded-xl font-mono text-sm" />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-url">
                  {tr('Reverse Tunnel URI')} <span className="text-red-500">*</span>
                </label>
                <Input
                  id="hc-url"
                  type="text"
                  value={connectorUrl}
                  onChange={(e) => setConnectorUrl(e.currentTarget.value)}
                  className="h-9 rounded-xl font-mono text-sm"
                  autoComplete="off"
                />
              </div>
              <div className="rounded-xl border border-indigo-200/80 bg-indigo-50/75 p-3 text-xs text-indigo-950 dark:border-indigo-500/35 dark:bg-indigo-950/35 dark:text-indigo-200">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold">{tr('Outbound Reverse Connect Command (run on remote node)')}</span>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2 py-0.5 text-[0.68rem] font-bold text-white hover:bg-indigo-700"
                    onClick={() => {
                      void navigator.clipboard?.writeText(reverseCommand);
                      setCopiedCmd(true);
                      window.setTimeout(() => setCopiedCmd(false), 1800);
                    }}
                  >
                    {copiedCmd ? <Check size={11} /> : <Copy size={11} />}
                    {copiedCmd ? tr('Copied') : tr('Copy CLI')}
                  </button>
                </div>
                <pre className="mt-1.5 overflow-x-auto rounded-lg bg-slate-900 p-2 font-mono text-[0.68rem] text-emerald-300">{reverseCommand}</pre>
                <p className="mt-1.5 text-[0.68rem] text-indigo-700 dark:text-indigo-300">
                  {tr('No inbound port required on the remote machine. The Connector dials out to Hub over WebSocket and auto-reconnects.')}
                </p>
              </div>
              <div>
                <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-token">
                  {tr('Bearer token')}
                  <span className="ml-2 text-[0.65rem] font-normal text-slate-400">{tr('(sent once to server vault — not stored or displayed after submit)')}</span>
                </label>
                <Input
                  id="hc-token"
                  ref={tokenInputRef}
                  type="password"
                  placeholder={tr('Optional')}
                  autoComplete="new-password"
                  onChange={(e) => { tokenRef.current = e.currentTarget.value; }}
                  className="h-9 rounded-xl text-sm"
                />
              </div>
            </div>
          )}

          {tunnelMode === 'docker-sandbox' && (
            <div className="space-y-3" data-docker-sandbox-builder>
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-label">{tr('Label')}</label>
                  <Input id="hc-label" placeholder={`${sandboxProfile}-sandbox`} value={label} onChange={(e) => setLabel(e.currentTarget.value)} className="h-9 rounded-xl text-sm" />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-env-label">{tr('Environment label')}</label>
                  <Input id="hc-env-label" placeholder={tr('Production')} value={environmentLabel} onChange={(e) => setEnvironmentLabel(e.currentTarget.value)} className="h-9 rounded-xl text-sm" />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-600 dark:text-slate-300" htmlFor="hc-env-id">{tr('Environment ID')}</label>
                  <Input id="hc-env-id" placeholder={`docker-${sandboxProfile}`} value={environmentId} onChange={(e) => setEnvironmentId(e.currentTarget.value)} className="h-9 rounded-xl font-mono text-sm" />
                </div>
              </div>

              <div className="space-y-2.5 rounded-xl border border-emerald-200/80 bg-emerald-50/75 p-3 text-xs text-emerald-950 dark:border-emerald-500/35 dark:bg-emerald-950/30 dark:text-emerald-100">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold">{tr('Isolated Docker Connector + Codex Sandbox')}</span>
                  <div className="flex flex-wrap items-center gap-1">
                    {DOCKER_SANDBOX_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applySandboxPreset(preset.id)}
                        className={cn(
                          'rounded-lg px-2 py-0.5 text-[0.66rem] font-bold transition',
                          sandboxProfile === preset.id
                            ? 'bg-emerald-600 text-white'
                            : 'bg-white text-emerald-800 hover:bg-emerald-100 dark:bg-slate-800 dark:text-emerald-300',
                        )}
                      >
                        {preset.id}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid gap-2 sm:grid-cols-4">
                  <label className="block text-[0.68rem] font-bold text-emerald-900 dark:text-emerald-200">
                    {tr('vCPU Limit')}
                    <select id="hc-docker-cpu" name="hc-docker-cpu" value={sandboxCpu} onChange={(e) => setSandboxCpu(Number(e.currentTarget.value))} className="mt-0.5 block w-full rounded-lg border border-emerald-200 bg-white px-2 py-1 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
                      {[0.5, 1, 2, 4, 8, 16].map((v) => <option key={v} value={v}>{`${v} vCPU`}</option>)}
                    </select>
                  </label>
                  <label className="block text-[0.68rem] font-bold text-emerald-900 dark:text-emerald-200">
                    {tr('Memory (RAM)')}
                    <select id="hc-docker-ram" name="hc-docker-ram" value={sandboxMemoryMb} onChange={(e) => setSandboxMemoryMb(Number(e.currentTarget.value))} className="mt-0.5 block w-full rounded-lg border border-emerald-200 bg-white px-2 py-1 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
                      {[1024, 2048, 4096, 8192, 16384].map((v) => <option key={v} value={v}>{`${v} MB`}</option>)}
                    </select>
                  </label>
                  <label className="block text-[0.68rem] font-bold text-emerald-900 dark:text-emerald-200">
                    {tr('/workspace tmpfs')}
                    <select id="hc-docker-tmpfs" name="hc-docker-tmpfs" value={sandboxTmpfsMb} onChange={(e) => setSandboxTmpfsMb(Number(e.currentTarget.value))} className="mt-0.5 block w-full rounded-lg border border-emerald-200 bg-white px-2 py-1 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
                      {[256, 512, 1024, 2048, 4096, 8192].map((v) => <option key={v} value={v}>{`${v} MB`}</option>)}
                    </select>
                  </label>
                  <label className="block text-[0.68rem] font-bold text-emerald-900 dark:text-emerald-200">
                    {tr('Lease TTL')}
                    <select id="hc-docker-ttl" name="hc-docker-ttl" value={sandboxTtlMinutes} onChange={(e) => setSandboxTtlMinutes(Number(e.currentTarget.value))} className="mt-0.5 block w-full rounded-lg border border-emerald-200 bg-white px-2 py-1 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
                      {[15, 30, 45, 60, 120, 240, 480, 1440].map((v) => <option key={v} value={v}>{v >= 60 ? `${v / 60}h (${v}m)` : `${v}m`}</option>)}
                    </select>
                  </label>
                </div>

                <div className="grid gap-2 sm:grid-cols-3">
                  <label className="block text-[0.68rem] font-bold text-emerald-900 dark:text-emerald-200">
                    {tr('Network Isolation')}
                    <select id="hc-docker-net" name="hc-docker-net" value={sandboxNetworkMode} onChange={(e) => setSandboxNetworkMode(e.currentTarget.value as DockerSandboxNetworkMode)} className="mt-0.5 block w-full rounded-lg border border-emerald-200 bg-white px-2 py-1 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
                      <option value="bridge">{tr('Bridge (Outbound NAT)')}</option>
                      <option value="none">{tr('Air-Gapped (none)')}</option>
                      <option value="host-gateway">{tr('Host Gateway')}</option>
                    </select>
                  </label>
                  <div className="text-[0.68rem] font-bold text-emerald-900 dark:text-emerald-200">
                    <span>{tr('Agent Runtimes')}</span>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {(['codex', 'claude', 'copilot'] as const).map((rt) => {
                        const active = sandboxRuntimes.includes(rt);
                        return (
                          <button
                            key={rt}
                            type="button"
                            onClick={() => {
                              setSandboxRuntimes((prev) =>
                                prev.includes(rt)
                                  ? prev.length > 1 ? prev.filter((item) => item !== rt) : prev
                                  : [...prev, rt],
                              );
                            }}
                            className={cn(
                              'rounded-md px-2 py-0.5 text-[0.65rem] font-bold uppercase transition',
                              active ? 'bg-emerald-700 text-white' : 'bg-white text-emerald-800 ring-1 ring-emerald-200 dark:bg-slate-800 dark:text-emerald-300 dark:ring-slate-700',
                            )}
                          >
                            {rt}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="flex flex-col justify-end pb-0.5 text-[0.68rem] text-emerald-900 dark:text-emerald-200">
                    <label className="inline-flex items-center gap-1.5 font-bold">
                      <input
                        id="hc-docker-ro"
                        name="hc-docker-ro"
                        type="checkbox"
                        checked={dockerBlueprint.readOnlyRootfs}
                        disabled={sandboxProfile === 'airgapped-review'}
                        onChange={(e) => setSandboxReadOnly(e.currentTarget.checked)}
                      />
                      {tr('Read-only RootFS')}
                    </label>
                    <span className="text-[0.62rem] text-emerald-700 dark:text-emerald-300/80">
                      {`cap-drop=ALL · no-new-privileges · pids=${dockerBlueprint.pidsLimit}`}
                    </span>
                  </div>
                </div>

                <div className="rounded-lg border border-emerald-200/80 bg-white/85 p-2 dark:border-slate-700 dark:bg-slate-900/70">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-[0.66rem] font-bold text-emerald-900 dark:text-emerald-200">
                      {tr('Vault Env Key References (passed as name-only -e KEY, never plaintext)')}
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {DOCKER_SANDBOX_COMMON_SECRET_KEYS.map((key) => {
                        const selected = sandboxSecretKeys.includes(key);
                        return (
                          <button
                            key={key}
                            type="button"
                            onClick={() => setSandboxSecretKeys((prev) => prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key])}
                            className={cn(
                              'rounded px-1.5 py-0.5 font-mono text-[0.62rem] font-bold transition',
                              selected ? 'bg-emerald-600 text-white' : 'bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:bg-slate-800 dark:text-emerald-300',
                            )}
                          >
                            {selected ? '✓ ' : '+ '}{key}
                          </button>
                        );
                      })}
                      {sandboxSecretKeys
                        .filter((key) => !(DOCKER_SANDBOX_COMMON_SECRET_KEYS as readonly string[]).includes(key))
                        .map((key) => (
                          <button
                            key={key}
                            type="button"
                            onClick={() => setSandboxSecretKeys((prev) => prev.filter((k) => k !== key))}
                            className="rounded bg-emerald-600 px-1.5 py-0.5 font-mono text-[0.62rem] font-bold text-white transition hover:bg-emerald-700"
                            title={tr('Remove')}
                          >
                            ✓ {key} ×
                          </button>
                        ))}
                    </div>
                  </div>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <Input
                      id="hc-docker-secret-key"
                      name="hc-docker-secret-key"
                      placeholder={tr('CUSTOM_API_KEY')}
                      value={customSecretKey}
                      onChange={(e) => setCustomSecretKey(e.currentTarget.value.toUpperCase().replace(/[^A-Z0-9_]/g, ''))}
                      className="h-7 max-w-[13rem] rounded-lg font-mono text-[0.68rem]"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="h-7 rounded-lg px-2 text-[0.65rem]"
                      disabled={!customSecretKey.trim()}
                      onClick={() => {
                        const clean = customSecretKey.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
                        if (clean && !sandboxSecretKeys.includes(clean)) setSandboxSecretKeys((prev) => [...prev, clean]);
                        setCustomSecretKey('');
                      }}
                    >
                      + {tr('Add Env Key')}
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-1 rounded-lg bg-white p-0.5 ring-1 ring-emerald-200 dark:bg-slate-900 dark:ring-slate-700">
                    {([
                      { id: 'run', label: 'docker run' },
                      { id: 'compose', label: 'docker-compose.yml' },
                      { id: 'dockerfile', label: 'Dockerfile' },
                    ] as const).map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setSandboxArtifactTab(tab.id)}
                        className={cn(
                          'rounded-md px-2 py-0.5 font-mono text-[0.65rem] font-bold transition',
                          sandboxArtifactTab === tab.id ? 'bg-slate-900 text-emerald-300 dark:bg-emerald-600 dark:text-white' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800',
                        )}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      className="rounded-lg bg-emerald-600 px-2 py-0.5 text-[0.68rem] font-bold text-white hover:bg-emerald-700"
                      onClick={() => {
                        void navigator.clipboard?.writeText(dockerBlueprint.dockerRunCommand);
                        setCopiedCmd(true);
                        window.setTimeout(() => setCopiedCmd(false), 1800);
                      }}
                    >
                      {copiedCmd ? tr('Copied') : tr('Copy docker run')}
                    </button>
                    <button
                      type="button"
                      className="rounded-lg bg-slate-800 px-2 py-0.5 text-[0.68rem] font-bold text-white hover:bg-slate-900"
                      onClick={() => {
                        void navigator.clipboard?.writeText(dockerBlueprint.dockerComposeYaml);
                        setCopiedCompose(true);
                        window.setTimeout(() => setCopiedCompose(false), 1800);
                      }}
                    >
                      {copiedCompose ? tr('Copied') : tr('Copy compose.yml')}
                    </button>
                    <button
                      type="button"
                      className="rounded-lg bg-slate-700 px-2 py-0.5 text-[0.68rem] font-bold text-white hover:bg-slate-800"
                      onClick={() => {
                        void navigator.clipboard?.writeText(dockerBlueprint.dockerfileSnippet);
                        setCopiedDockerfile(true);
                        window.setTimeout(() => setCopiedDockerfile(false), 1800);
                      }}
                    >
                      {copiedDockerfile ? tr('Copied') : tr('Copy Dockerfile')}
                    </button>
                  </div>
                </div>

                <pre className="max-h-40 overflow-auto rounded-lg bg-slate-900 p-2 font-mono text-[0.66rem] text-emerald-300">
                  {sandboxArtifactTab === 'run'
                    ? dockerBlueprint.dockerRunCommand
                    : sandboxArtifactTab === 'compose'
                      ? dockerBlueprint.dockerComposeYaml
                      : dockerBlueprint.dockerfileSnippet}
                </pre>
              </div>
            </div>
          )}

          {formError && (
            <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 dark:border-red-500/40 dark:bg-red-950/40 dark:text-red-300">
              {formError}
            </p>
          )}

          {tunnelMode === 'direct' && testState.phase === 'done' && (
            <div
              role="status"
              className={cn(
                'rounded-xl border px-3 py-2 text-xs',
                testState.result.ok
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/35 dark:bg-emerald-950/40 dark:text-emerald-300'
                  : 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/35 dark:bg-red-950/40 dark:text-red-300',
              )}
            >
              {testState.result.ok
                ? <span className="flex items-center gap-1.5"><Check size={12} className="shrink-0" /> {tr('Connection successful')}</span>
                : <span>{tr('Test failed:')} {testState.result.error ?? tr('unknown error')}</span>}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/75 bg-slate-50/75 px-5 py-3 dark:border-slate-700/75 dark:bg-slate-900/80">
          <div>
            {tunnelMode === 'direct' ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-8 rounded-xl text-xs"
                disabled={testState.phase === 'testing' || saving || !connectorUrl.trim()}
                onClick={() => void handleTest()}
              >
                {testState.phase === 'testing' ? <><Loader2 size={12} className="mr-1 animate-spin" />{tr('Testing…')}</> : tr('Test')}
              </Button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="secondary" size="sm" className="h-8 rounded-xl text-xs" onClick={onCancel}>
              {tr('Cancel')}
            </Button>
            {tunnelMode === 'docker-sandbox' ? (
              <>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="h-8 rounded-xl text-xs"
                  disabled={saving || launchingSandbox || !connectorUrl.trim()}
                  onClick={() => void handleSave()}
                >
                  {saving ? <Loader2 size={12} className="mr-1 animate-spin" /> : null}
                  {tr('Register URI only')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 rounded-xl bg-emerald-600 text-xs text-white hover:bg-emerald-700"
                  disabled={launchingSandbox || saving}
                  onClick={() => void handleLaunchDockerSandbox()}
                >
                  {launchingSandbox ? <Loader2 size={12} className="mr-1 animate-spin" /> : <Box size={13} className="mr-1" />}
                  {launchingSandbox ? tr('Launching Sandbox…') : tr('Launch Ephemeral Sandbox Now')}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                className="h-8 rounded-xl text-xs"
                disabled={saving || !connectorUrl.trim()}
                onClick={() => void handleSave()}
              >
                {saving ? <Loader2 size={12} className="mr-1 animate-spin" /> : <Plus size={12} className="mr-1" />}
                {saving ? tr('Saving…') : tr('Add')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
