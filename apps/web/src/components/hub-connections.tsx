import { isPlainEnter } from '../lib/ime';
import { useI18n } from '../lib/i18n';
/**
 * HubConnectionsPanel — Multi-environment Control Plane Master-Detail Workbench
 *
 * Security contract:
 * - Bearer tokens are accepted only via an uncontrolled ref-backed input inside AddConnectionModal.
 * - Tokens are sent once to the server vault on create/test and immediately discarded before async calls.
 * - No token is ever stored in React state, localStorage, sessionStorage, or DOM after submission.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Box,
  ChevronDown,
  ChevronUp,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RefreshCcw,
  Search,
  Server,
  ShieldCheck,
  Star,
  UserPlus,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  ApiResponseError,
  api,
  recoveryEpoch,
  recoveryScope,
  type ConnectorUser,
  type ConnectorUsersByConnection,
  type HubConnection,
  type HubPrincipal,
  type HubUser,
} from '../api';
import { HubUserAccess } from './HubUserAccess';
import { ConnectorMemberManager } from './AccessRoleMatrix';
import { HubLoginActivity } from './HubLoginActivity';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Input } from './ui/input';
import { cn } from '../lib/cn';
import { MaintenanceRecoveryNotice, useMaintenanceRecovery } from './maintenance-recovery';
import { ConnectionControlRecoveryNotice, useConnectionControlRecovery } from './connection-control-recovery';
import { LifecycleRecoveryNotice, useLifecycleRecovery } from './lifecycle-maintenance';
import { ConnectionHealthPill } from './ConnectionHealth';
import { AddConnectionModal } from './AddConnectionModal';
import { NodeDetailWorkbench, type NodeRuntimeMeta } from './NodeDetailWorkbench';
import {
  isReverseTunnelConnection,
  scoreConnectionHealth,
  summarizeConnectorTopology,
  type ConnectorTopologyGroupBy,
  type ConnectorTunnelMode,
  type HubDockerEngineStatus,
  type HubDockerSandboxInstance,
} from '../lib/connector-architecture';
export { ConnectionHealthPill, connectionHealthSummary, EnvBadge } from './ConnectionHealth';

/** Interval (ms) for auto-polling the connection health from /api/hub/v1/connections. */
const HEALTH_POLL_INTERVAL_MS = 30_000;
const NODE_META_PREFETCH_LIMIT = 8;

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

function envLabel(conn: HubConnection) {
  return conn.environmentLabel ?? conn.label ?? conn.id;
}

function ownerLabel(conn: HubConnection, users: HubUser[]) {
  return conn.ownerUserLabel
    ?? users.find((user) => user.id === conn.ownerUserId)?.label
    ?? conn.ownerUserId
    ?? 'default';
}

function compactEndpoint(conn: HubConnection, localLabel: string): string {
  if (conn.kind === 'local') return localLabel;
  const raw = conn.connectorUrl ?? conn.id;
  return raw.replace(/^https?:\/\//, '').replace(/\/$/, '');
}

// ---------------------------------------------------------------------------
// Main Panel
// ---------------------------------------------------------------------------
export function AccessControlPage({
  principal,
  users,
  connections,
  connectorConnections,
  loading,
  connectorLoading,
  hubUnavailable = false,
  connectorUnavailable = false,
  onCreate,
  onRename,
  onCreateConnectorUser,
  onRenameConnectorUser,
}: {
  principal?: HubPrincipal | undefined;
  users: HubUser[];
  connections: HubConnection[];
  connectorConnections: ConnectorUsersByConnection[];
  loading: boolean;
  connectorLoading: boolean;
  hubUnavailable?: boolean;
  connectorUnavailable?: boolean;
  onCreate: (label: string) => Promise<HubUser>;
  onRename: (id: string, label: string) => Promise<void>;
  onCreateConnectorUser: (connectionId: string, label: string) => Promise<void>;
  onRenameConnectorUser: (connectionId: string, id: string, label: string) => Promise<void>;
}) {
  const { t: tr } = useI18n();
  const [newLabel, setNewLabel] = useState('');
  const [savingNew, setSavingNew] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [editingLabel, setEditingLabel] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [error, setError] = useState<string>();
  const [search, setSearch] = useState('');
  const [accessUserId, setAccessUserId] = useState<string>();
  const accessUser = users.find(user => user.id === accessUserId);
  const accessPanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (accessUser && !window.matchMedia('(min-width: 1024px)').matches) accessPanel.current?.scrollIntoView({ block: 'start' });
  }, [accessUser?.id]);
  const visibleUsers = users.filter(user => `${user.label} ${user.id}`.toLowerCase().includes(search.trim().toLowerCase()));

  async function handleCreate() {
    if (savingNew || loading) return;
    const label = newLabel.trim();
    if (!label) { setError(tr('User label is required.')); return; }
    setError(undefined);
    setSavingNew(true);
    try {
      const created = await onCreate(label);
      setNewLabel('');
      setAccessUserId(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingNew(false);
    }
  }

  async function handleRename(user: HubUser) {
    if (savingEdit || loading) return;
    const label = editingLabel.trim();
    if (!label) { setError(tr('User label is required.')); return; }
    if (label === user.label) { setEditingId(undefined); return; }
    setError(undefined);
    setSavingEdit(true);
    try {
      await onRename(user.id, label);
      setEditingId(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdit(false);
    }
  }

  const connectionCountByUser = useMemo(() => {
    const counts = new Map<string, number>();
    for (const connection of connections) {
      const ownerId = connection.ownerUserId ?? 'default';
      counts.set(ownerId, (counts.get(ownerId) ?? 0) + 1);
    }
    return counts;
  }, [connections]);

  const defaultUser = users.find((user) => user.id === 'default');

  return (
    <Card className="aod-access-panel min-w-0 overflow-hidden border-white/80 bg-white/82 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/70 px-4 py-3.5 sm:px-5" aria-label={tr("People overview")}>
        <div className="flex min-w-0 items-center gap-2">
          <ShieldCheck size={20} className="shrink-0 text-blue-600" />
          <h3 className="text-lg font-bold tracking-tight text-slate-950">{tr("People & access")}</h3>
          {loading ? <Loader2 size={16} className="shrink-0 animate-spin text-blue-600" /> : null}
        </div>
        <div className="flex flex-wrap gap-2 text-xs text-slate-500">
          <span className="rounded-xl border border-slate-200/80 bg-slate-50/80 px-2.5 py-1"><strong className="text-slate-900">{loading ? '…' : hubUnavailable ? tr("Unavailable") : users.length}</strong> {tr("people")}</span>
          <span className="rounded-xl border border-slate-200/80 bg-slate-50/80 px-2.5 py-1"><strong className="text-slate-900">{connections.length}</strong> {tr("environments")}</span>
          <span className="rounded-xl border border-slate-200/80 bg-slate-50/80 px-2.5 py-1"><strong className="text-slate-900">{connectorLoading ? '…' : connectorUnavailable ? tr("Unavailable") : connectorConnections.reduce((sum, connection) => sum + connection.users.length, 0)}</strong> {tr("connector accounts")}</span>
        </div>
      </div>

      <details className="border-b border-slate-100 px-3 py-2 sm:px-4">
        <summary className="cursor-pointer text-xs font-semibold text-slate-500">{tr("How access works")}</summary>
      <div className="mt-3 grid gap-3 md:grid-cols-3" aria-label={tr("How access works")}>
        <div><p className="text-sm font-black text-slate-900">{tr("1. Hub identity")}</p><p className="mt-1 text-xs leading-relaxed text-slate-600">{tr("A person or owner record in this Hub. A separate member login key is required to sign in. Record names are not usernames or passwords.")}</p></div>
        <div><p className="text-sm font-black text-slate-900">{tr("2. Environment access")}</p><p className="mt-1 text-xs leading-relaxed text-slate-600">{tr("Ownership or an explicit grant determines access. A new Hub user does not inherit the default owner's environments or sessions.")}</p></div>
        <div><p className="text-sm font-black text-slate-900">{tr("3. Connector identity")}</p><p className="mt-1 text-xs leading-relaxed text-slate-600">{tr("A node-local account, separate from Hub login and from the agent runtime installation. Matching names do not link these identities.")}</p></div>
        <p className="text-xs leading-relaxed text-slate-500 md:col-span-3">{tr("Create a Hub record, then open Manage access to issue a member login key and share a Codex session.")} {defaultUser ? tr('Default owner record: {name}.', { name: defaultUser.label }) : ''} {tr("Environment counts include only this login's visible connections.")} <a href="#/shared" className="text-blue-700 underline">{tr("Shared with me")}</a></p>
        <p className="text-xs md:col-span-3">{principal ? tr('Signed in as {user} · {role}', { user: principal.userId, role: tr(principal.admin ? 'Administrator' : 'Member — user and login-key administration is unavailable') }) : tr('Checking permissions — administration disabled.')}</p>
      </div>
      </details>

      <div className="grid items-start gap-4 p-3 sm:p-4 lg:grid-cols-[minmax(18rem,24rem)_minmax(0,1fr)]" aria-label={tr("People workspace")}>
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-sm font-bold text-slate-950">{tr("People")}</p>
            </div>
            <Users size={18} className="shrink-0 text-blue-500" />
          </div>

          {principal?.admin ? <form className="mt-2 flex flex-wrap gap-2" aria-label={tr("Add a person")} onSubmit={event => { event.preventDefault(); void handleCreate(); }}>
            <Input aria-label={tr("New Hub user label")} className="h-9 min-w-0 flex-[1_1_10rem] text-sm" placeholder={tr("New person's name")} value={newLabel} disabled={savingNew || loading || hubUnavailable} maxLength={120} onChange={event => setNewLabel(event.currentTarget.value)} />
            <Button type="submit" size="sm" className="h-9" disabled={savingNew || loading || hubUnavailable || !newLabel.trim()}>
              {savingNew ? <Loader2 size={14} className="animate-spin" /> : <UserPlus size={14} />} {tr("Create Hub record")}
            </Button>
          </form> : null}
          {error ? <p role="alert" className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">{error}</p> : null}
          <Input aria-label={tr("Search Hub users")} className="mt-3" placeholder={tr("Search by name or record ID")} value={search} onChange={event => setSearch(event.currentTarget.value)} />

          <ul className="mt-2 grid gap-2 lg:max-h-[calc(100dvh-19rem)] lg:overflow-y-auto" aria-label={tr("Hub people")}>
            {visibleUsers.map((user) => {
              const ownedCount = connectionCountByUser.get(user.id) ?? 0;
              return (
                <li key={user.id} className={`group min-w-0 rounded-xl border p-2 transition-colors ${accessUserId === user.id ? 'border-blue-300 bg-blue-50/60' : 'border-slate-200 bg-white hover:border-blue-200'}`}>
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-blue-100 text-sm font-bold text-blue-700">
                      {user.label.trim().slice(0, 1).toUpperCase() || 'U'}
                    </div>
                    <div className="min-w-0 flex-1">
                      {editingId === user.id ? (
                        <Input
                          aria-label={tr('Rename user {name}', { name: user.label })}
                          className="h-8 rounded-xl text-sm font-bold"
                          autoFocus
                          disabled={savingEdit}
                          maxLength={120}
                          value={editingLabel}
                          onChange={(event) => setEditingLabel(event.currentTarget.value)}
                          onKeyDown={(event) => {
                            if (isPlainEnter(event)) void handleRename(user);
                            if (event.key === 'Escape') setEditingId(undefined);
                          }}
                        />
                      ) : (
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <p className="truncate text-sm font-black text-slate-950">{user.label}</p>
                          {user.id === 'default' ? <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[0.62rem] font-black uppercase tracking-[0.08em] text-blue-700">default</span> : null}
                        </div>
                      )}
                      <p className="mt-0.5 text-xs text-slate-500">{tr(ownedCount === 1 ? '{count} owned environment' : '{count} owned environments', { count: ownedCount })}</p>
                    </div>
                    {principal?.admin ? editingId === user.id ? (
                      <Button type="button" size="sm" className="h-8 rounded-xl px-2 text-xs" disabled={savingEdit} onClick={() => void handleRename(user)}>
                        {savingEdit ? <Loader2 size={12} className="animate-spin" /> : tr('Save')}
                      </Button>
                    ) : (
                      <button
                        type="button"
                        className="grid h-8 w-8 shrink-0 place-items-center rounded-xl text-slate-500 opacity-80 transition hover:bg-blue-50 hover:text-blue-600 group-hover:opacity-100"
                        onClick={() => { setEditingId(user.id); setEditingLabel(user.label); }}
                        aria-label={tr('Rename user {name}', { name: user.label })}
                        title={tr("Rename user")}
                      >
                        <Pencil size={14} />
                      </button>
                    ) : null}
                    {editingId === user.id ? <Button type="button" variant="ghost" size="sm" disabled={savingEdit} onClick={() => setEditingId(undefined)}>{tr("Cancel")}</Button> : null}
                  </div>
                  {principal?.admin ? <div className="mt-1 flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      {user.usage ? <details className="text-xs text-slate-500">
                        <summary className="cursor-pointer py-1">{user.usage.lastLoginAt ? tr('Last login {date}', { date: new Date(user.usage.lastLoginAt).toLocaleDateString() }) : tr('No member login recorded')}</summary>
                        <p className="mt-1">{tr("Login:")} {user.usage.lastLoginAt ? new Date(user.usage.lastLoginAt).toLocaleString() : tr('Not recorded')}</p>
                        <p className="mt-1">{tr("Active:")} {user.usage.lastActiveAt ? new Date(user.usage.lastActiveAt).toLocaleString() : tr('Not recorded')}</p>
                      </details> : null}
                    </div>
                    <Button type="button" size="sm" variant="secondary" className="h-7 shrink-0 px-2 text-xs" aria-label={tr("Manage access")} aria-pressed={accessUserId === user.id} disabled={loading || hubUnavailable} onClick={() => setAccessUserId(user.id)}>{tr("Access")}</Button>
                  </div> : null}
                </li>
              );
            })}
            {!loading && visibleUsers.length === 0 ? <li className="rounded-2xl border border-dashed border-slate-200 bg-slate-50 px-4 py-8 text-center text-sm text-slate-500">{tr(users.length ? 'No matching Hub users.' : 'No Hub user records loaded.')}</li> : null}
          </ul>
        </div>

        <div ref={accessPanel} className="min-w-0 scroll-mt-3 space-y-2 lg:sticky lg:top-0" aria-label={tr("Selected person access")}>
          {principal?.admin && accessUser ? <>
            <div className="flex justify-end"><Button size="sm" variant="ghost" onClick={() => setAccessUserId(undefined)}>{tr("Close access panel")}</Button></div>
            <HubUserAccess key={recoveryScope() + ':' + accessUser.id} user={accessUser} actorUserId={principal.userId} connections={connections.filter(connection => connection.ownerUserId === principal.userId)} />
          </> : principal?.admin ? <div className="hidden rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center lg:block">
            <p className="text-sm font-semibold text-slate-700">{tr("Select a person to manage access")}</p>
            <p className="mt-1 text-xs text-slate-500">{tr("Roles, environments and login keys appear here.")}</p>
          </div> : principal ? <ConnectorMemberManager /> : null}
        </div>
      </div>

      {principal?.admin ? <HubLoginActivity key={recoveryScope()} users={users} /> : null}
      <details className="border-t border-slate-200 p-5">
      <summary className="cursor-pointer text-sm font-semibold text-slate-600">{tr("Advanced · Connector accounts")}</summary>
      <p className="mt-2 text-xs text-slate-500">{tr("Node-local records, not member logins. You do not need one to share a Codex environment.")}</p>
      <ConnectorUsersPanel
        connections={connectorConnections}
        loading={connectorLoading}
        unavailable={connectorUnavailable}
        onCreate={onCreateConnectorUser}
        onRename={onRenameConnectorUser}
      />
      </details>
    </Card>
  );
}

export const HubUsersPanel = AccessControlPage;

function ConnectorUsersPanel({
  connections,
  loading,
  unavailable,
  onCreate,
  onRename,
}: {
  connections: ConnectorUsersByConnection[];
  loading: boolean;
  unavailable: boolean;
  onCreate: (connectionId: string, label: string) => Promise<void>;
  onRename: (connectionId: string, id: string, label: string) => Promise<void>;
}) {
  const { t: tr } = useI18n();
  return (
    <div className="border-t border-blue-100 bg-slate-50/70 p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-black text-slate-950">{tr("Connector-local accounts")}</p>
          <p className="mt-1 max-w-3xl text-xs text-slate-500">{tr("Grouped by environment. These records are not website logins, OS users, or separate Codex subscriptions. Adding one does not change the current connection credential.")}</p>
        </div>
        {loading ? <Loader2 size={18} className="shrink-0 animate-spin text-blue-500" /> : <ShieldCheck size={18} className="shrink-0 text-blue-500" />}
      </div>

      <div className="mt-4 grid gap-3">
        {connections.map((connection) => (
          <fieldset key={connection.id} disabled={loading} className="min-w-0"><ConnectorUsersConnectionCard connection={connection} onCreate={onCreate} onRename={onRename} /></fieldset>
        ))}
        {!loading && connections.length === 0 ? <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-8 text-center text-sm text-slate-500">{unavailable ? tr('Account directory could not be loaded. Refresh directories to retry.') : tr('No connector environments are available for connector user management.')}</div> : null}
      </div>
    </div>
  );
}

function ConnectorUsersConnectionCard({
  connection,
  onCreate,
  onRename,
}: {
  connection: ConnectorUsersByConnection;
  onCreate: (connectionId: string, label: string) => Promise<void>;
  onRename: (connectionId: string, id: string, label: string) => Promise<void>;
}) {
  const { t: tr } = useI18n();
  const [newLabel, setNewLabel] = useState('');
  const [savingNew, setSavingNew] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [editingLabel, setEditingLabel] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [error, setError] = useState<string>();
  const label = envLabel(connection);

  async function handleCreate() {
    if (savingNew) return;
    const next = newLabel.trim();
    if (!next) { setError(tr('Connector account label is required.')); return; }
    setError(undefined);
    setSavingNew(true);
    try {
      await onCreate(connection.id, next);
      setNewLabel('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingNew(false);
    }
  }

  async function handleRename(user: ConnectorUser) {
    if (savingEdit) return;
    const next = editingLabel.trim();
    if (!next) { setError(tr('Connector account label is required.')); return; }
    if (next === user.label) { setEditingId(undefined); return; }
    setError(undefined);
    setSavingEdit(true);
    try {
      await onRename(connection.id, user.id, next);
      setEditingId(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdit(false);
    }
  }

  return (
    <section className="rounded-3xl border border-white bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <p className="truncate text-sm font-black text-slate-950">{label}</p>
            <Badge variant={connection.supported ? 'running' : 'muted'} className="text-[0.62rem]">{tr(connection.supported ? 'Directory available' : 'Directory unavailable')}</Badge>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[0.62rem] font-black uppercase tracking-[0.08em] text-slate-500">{connection.kind}</span>
          </div>
          <p className="mt-1 break-all text-xs text-slate-500">{connection.environmentId ?? connection.id} · {connection.supported ? tr('{count} accounts', { count: connection.userCount }) : tr('account count unknown')}</p>
          <p className="mt-1 text-xs text-slate-500">{tr("Hub owner:")} {connection.ownerUserLabel ?? connection.ownerUserId ?? tr('Not reported')}</p>
        </div>
        {connection.supported ? (
          <div className="flex w-full min-w-0 max-w-sm gap-2 sm:w-auto sm:flex-1">
            <Input
              aria-label={tr('New connector account for {name}', { name: label })}
              className="h-9 rounded-2xl bg-white text-sm"
              placeholder={tr("New connector account")}
              value={newLabel}
              disabled={savingNew}
              maxLength={120}
              onChange={(event) => setNewLabel(event.currentTarget.value)}
              onKeyDown={(event) => { if (isPlainEnter(event)) void handleCreate(); }}
            />
            <Button type="button" className="h-9 rounded-2xl px-3 text-xs font-black" disabled={savingNew || !newLabel.trim()} onClick={() => void handleCreate()}>
              {savingNew ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} {tr("Add")}
            </Button>
          </div>
        ) : null}
      </div>

      {error ? <p className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">{error}</p> : null}
      {connection.error ? <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">{connection.error}</p> : null}

      {connection.supported ? (
        <ul className="mt-3 grid gap-2 sm:grid-cols-2">
          {connection.users.map((user) => (
            <li key={user.id} className="rounded-2xl border border-slate-200/80 bg-slate-50 px-3 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <div className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-white text-xs font-black text-blue-700 ring-1 ring-blue-100">{user.label.trim().slice(0, 1).toUpperCase() || 'C'}</div>
                <div className="min-w-0 flex-1">
                  {editingId === user.id ? (
                    <Input
                      aria-label={tr('Rename connector account {name}', { name: user.label })}
                      className="h-8 rounded-xl text-sm font-bold"
                      autoFocus
                      disabled={savingEdit}
                      maxLength={120}
                      value={editingLabel}
                      onChange={(event) => setEditingLabel(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (isPlainEnter(event)) void handleRename(user);
                        if (event.key === 'Escape') setEditingId(undefined);
                      }}
                    />
                  ) : <p className="truncate text-sm font-black text-slate-900">{user.label}</p>}
                  <p className="text-[0.68rem] text-slate-500">{tr(user.id === 'default' ? 'Default node account' : 'Local record · not a login')}</p>
                  <p className="mt-1 break-all font-mono text-[0.62rem] text-slate-400">ID: {user.id}</p>
                </div>
                {editingId === user.id ? (
                  <Button type="button" size="sm" className="h-8 rounded-xl px-2 text-xs" disabled={savingEdit} onClick={() => void handleRename(user)}>
                    {savingEdit ? <Loader2 size={12} className="animate-spin" /> : tr('Save')}
                  </Button>
                ) : (
                  <button
                    type="button"
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-xl text-slate-500 transition hover:bg-blue-50 hover:text-blue-600"
                    onClick={() => { setEditingId(user.id); setEditingLabel(user.label); }}
                    aria-label={tr('Rename connector account {name}', { name: user.label })}
                    title={tr("Rename connector account")}
                  >
                    <Pencil size={14} />
                  </button>
                )}
                {editingId === user.id ? <Button type="button" variant="ghost" size="sm" disabled={savingEdit} onClick={() => setEditingId(undefined)}>{tr("Cancel")}</Button> : null}
              </div>
            </li>
          ))}
          {connection.users.length === 0 ? <li className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-6 text-center text-sm text-slate-500 sm:col-span-2">{tr("No connector accounts yet.")}</li> : null}
        </ul>
      ) : null}
    </section>
  );
}

export function HubConnectionsPanel({
  /** Connections already fetched from /sessions/state — shown immediately without extra request */
  initialConnections,
}: {
  initialConnections?: HubConnection[];
}) {
  const { t: tr } = useI18n();
  const maintenanceRecovery = useMaintenanceRecovery();
  const controlRecovery = useConnectionControlRecovery();
  const lifecycleRecovery = useLifecycleRecovery();
  const [connections, setConnections] = useState<HubConnection[]>(initialConnections ?? []);
  const [users, setUsers] = useState<HubUser[]>([]);
  const [loading, setLoading] = useState(!initialConnections);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addInitialMode, setAddInitialMode] = useState<ConnectorTunnelMode>('direct');
  const [selectedId, setSelectedId] = useState<string | undefined>(() => initialConnections?.[0]?.id);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'degraded' | 'disabled'>('all');
  const [groupBy, setGroupBy] = useState<ConnectorTopologyGroupBy>('environment');
  const [error, setError] = useState<string>();
  const [lastPollAt, setLastPollAt] = useState<number | undefined>();
  const [dockerEngine, setDockerEngine] = useState<HubDockerEngineStatus | undefined>();
  const [dockerSandboxes, setDockerSandboxes] = useState<HubDockerSandboxInstance[]>([]);
  const [sandboxesOpen, setSandboxesOpen] = useState(false);
  const [sandboxBusyId, setSandboxBusyId] = useState<string | undefined>();
  const [expandedSandboxLogId, setExpandedSandboxLogId] = useState<string | undefined>();
  const [nodeMetaById, setNodeMetaById] = useState<Record<string, NodeRuntimeMeta>>({});
  const prefetchedIdsRef = useRef<Set<string>>(new Set());

  const refreshDockerSandboxes = useCallback(async () => {
    try {
      const res = await api.hubDockerSandboxes();
      setDockerEngine(res.engine);
      const list = res.sandboxes ?? [];
      setDockerSandboxes(list);
      if (list.length > 0) setSandboxesOpen(true);
    } catch {
      // Optional endpoint; ignore on older hubs
    }
  }, []);

  const refresh = useCallback(async () => {
    setError(undefined);
    setLoading(true);
    try {
      const data = await api.sessionsState();
      if (data.connections) setConnections(data.connections);
      else setConnections((await api.hubConnections()).connections);
      setLastPollAt(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshUsers = useCallback(async () => {
    try {
      const data = await api.hubUsers();
      setUsers(data.users);
    } catch (err) {
      if (err instanceof ApiResponseError && err.status === 403) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (initialConnections !== undefined) {
      setConnections(initialConnections);
      setLoading(false);
      setLastPollAt(Date.now());
    }
  }, [initialConnections]);
  useEffect(() => { void refreshUsers(); }, [refreshUsers]);
  useEffect(() => { void refreshDockerSandboxes(); }, [refreshDockerSandboxes]);

  const hasLiveConnections = initialConnections !== undefined;
  useEffect(() => {
    if (hasLiveConnections) return;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh();
    }, HEALTH_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasLiveConnections, refresh]);

  // Reset cached metadata on account/scope switch.
  useEffect(() => {
    prefetchedIdsRef.current.clear();
    setNodeMetaById({});
  }, [maintenanceRecovery.scope, maintenanceRecovery.epoch]);

  const handleMetaLoaded = useCallback((connectionId: string, next: NodeRuntimeMeta) => {
    setNodeMetaById((current) => ({
      ...current,
      [connectionId]: {
        caps: next.caps ?? current[connectionId]?.caps,
        selfUpdate: next.selfUpdate ?? current[connectionId]?.selfUpdate,
      },
    }));
  }, []);

  // Lazily prefetch lightweight version + runtime metadata for visible enabled nodes.
  useEffect(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const epoch = maintenanceRecovery.epoch;
    const candidates = connections
      .filter((conn) => conn.status !== 'disabled' && !prefetchedIdsRef.current.has(conn.id))
      .slice(0, NODE_META_PREFETCH_LIMIT);
    if (candidates.length === 0) return;
    const controller = new AbortController();
    for (const conn of candidates) prefetchedIdsRef.current.add(conn.id);
    void Promise.allSettled(
      candidates.map(async (conn) => {
        const [capsRes, selfRes] = await Promise.allSettled([
          api.hubConnectionCapabilities(conn.id),
          api.hubSelfUpdateStatus(conn.id, controller.signal),
        ]);
        if (controller.signal.aborted || epoch !== recoveryEpoch()) return;
        const caps = capsRes.status === 'fulfilled' ? capsRes.value : undefined;
        const selfUpdate = selfRes.status === 'fulfilled' ? selfRes.value.update : undefined;
        if (caps || selfUpdate) {
          handleMetaLoaded(conn.id, {
            ...(caps ? { caps } : {}),
            ...(selfUpdate ? { selfUpdate } : {}),
          });
        } else {
          prefetchedIdsRef.current.delete(conn.id);
        }
      }),
    );
    return () => controller.abort();
  }, [connections, maintenanceRecovery.epoch, handleMetaLoaded]);

  const connectionsWithOwnerLabels = useMemo(() => connections.map((connection) => {
    if (connection.ownerUserLabel) return connection;
    const user = users.find((item) => item.id === (connection.ownerUserId ?? 'default'));
    return user ? { ...connection, ownerUserLabel: user.label } : connection;
  }), [connections, users]);

  const filteredConnections = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return connectionsWithOwnerLabels.filter((conn) => {
      if (statusFilter !== 'all' && conn.status !== statusFilter) return false;
      if (!q) return true;
      return (
        envLabel(conn).toLowerCase().includes(q)
        || (conn.connectorUrl ?? '').toLowerCase().includes(q)
        || (conn.environmentId ?? '').toLowerCase().includes(q)
        || conn.id.toLowerCase().includes(q)
        || ownerLabel(conn, users).toLowerCase().includes(q)
      );
    });
  }, [connectionsWithOwnerLabels, users, searchQuery, statusFilter]);

  const topology = useMemo(
    () => summarizeConnectorTopology(filteredConnections, users, groupBy),
    [filteredConnections, users, groupBy],
  );
  const fullTopology = useMemo(
    () => summarizeConnectorTopology(connectionsWithOwnerLabels, users, groupBy),
    [connectionsWithOwnerLabels, users, groupBy],
  );

  // Keep a valid selected node whenever the connection list changes.
  useEffect(() => {
    if (connectionsWithOwnerLabels.length === 0) {
      setSelectedId(undefined);
      setMobileDetailOpen(false);
      return;
    }
    if (!selectedId || !connectionsWithOwnerLabels.some((c) => c.id === selectedId)) {
      const next = filteredConnections[0]?.id ?? connectionsWithOwnerLabels[0]?.id;
      setSelectedId(next);
    }
  }, [connectionsWithOwnerLabels, filteredConnections, selectedId]);

  const selectedConn = useMemo(
    () => connectionsWithOwnerLabels.find((c) => c.id === selectedId) ?? filteredConnections[0] ?? connectionsWithOwnerLabels[0],
    [connectionsWithOwnerLabels, filteredConnections, selectedId],
  );

  const selectedPoolRole = useMemo<'primary' | 'failover' | undefined>(() => {
    if (!selectedConn) return undefined;
    for (const group of fullTopology.groups) {
      if (group.total <= 1) continue;
      if (group.primaryConnectionId === selectedConn.id) return 'primary';
      if (group.failoverConnectionIds.includes(selectedConn.id)) return 'failover';
    }
    return undefined;
  }, [fullTopology.groups, selectedConn]);

  async function handleDelete(id: string) {
    await api.hubDeleteConnection(id);
    setConnections((current) => current.filter((c) => c.id !== id));
    if (selectedId === id) {
      setSelectedId(undefined);
      setMobileDetailOpen(false);
    }
  }

  async function handleRename(id: string, label: string) {
    const { connection } = await api.hubUpdateConnection(id, { label, environmentLabel: label });
    setConnections((current) => current.map((conn) => (conn.id === id ? connection : conn)));
  }

  function handleSaved(conn: HubConnection) {
    setConnections((current) => [...current.filter((c) => c.id !== conn.id), conn]);
    setSelectedId(conn.id);
    setAddModalOpen(false);
  }

  function handleSandboxLaunched(sandbox: HubDockerSandboxInstance, conn?: HubConnection) {
    setDockerSandboxes((current) => [sandbox, ...current.filter((item) => item.id !== sandbox.id)]);
    setSandboxesOpen(true);
    if (conn) {
      setConnections((current) => [...current.filter((c) => c.id !== conn.id), conn]);
      setSelectedId(conn.id);
    }
    setAddModalOpen(false);
    void refreshDockerSandboxes();
  }

  async function handleRenewSandbox(sandboxId: string) {
    setSandboxBusyId(sandboxId);
    try {
      const { sandbox } = await api.hubRenewDockerSandbox(sandboxId, 60);
      setDockerSandboxes((current) => current.map((item) => (item.id === sandbox.id ? sandbox : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSandboxBusyId(undefined);
    }
  }

  async function handleStopSandbox(sandboxId: string, removeRecord: boolean) {
    setSandboxBusyId(sandboxId);
    try {
      const { sandbox } = await api.hubStopDockerSandbox(sandboxId, removeRecord);
      if (removeRecord) {
        setDockerSandboxes((current) => current.filter((item) => item.id !== sandboxId));
      } else {
        setDockerSandboxes((current) => current.map((item) => (item.id === sandbox.id ? sandbox : item)));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSandboxBusyId(undefined);
    }
  }

  return (
    <div className="space-y-3.5">
      <Card className="aod-hub-panel aod-cp-surface border p-4 shadow-xs sm:p-5">
        {/* Compact Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[0.66rem] font-black uppercase tracking-[0.18em] text-blue-600 dark:text-blue-400">
                {tr('Hub Connections')}
              </p>
              <ConnectionHealthPill
                connections={connectionsWithOwnerLabels}
                {...(lastPollAt !== undefined ? { lastPollAt } : {})}
                polling={loading}
              />
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2">
              <h3 className="text-base font-black tracking-[-0.03em] text-slate-950 dark:text-slate-100 sm:text-lg">
                {tr('Nodes & Runtimes')}
              </h3>
              {connectionsWithOwnerLabels.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[0.68rem]" data-connector-topology>
                  <span className="rounded-lg bg-slate-100 px-2 py-0.5 font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                    {fullTopology.uniqueEnvironments} {tr('Envs')} · {fullTopology.totalConnections} {tr('Nodes')}
                  </span>
                  {fullTopology.reverseCount > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-2 py-0.5 font-semibold text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300">
                      <ArrowLeftRight size={10} />
                      {fullTopology.reverseCount} {tr('Reverse NAT')}
                    </span>
                  )}
                  <span className="rounded-lg bg-emerald-50 px-2 py-0.5 font-mono font-bold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                    {tr('Pool Health')} {fullTopology.overallHealthScore}%
                  </span>
                </div>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <a
              href="#/shared"
              className="hidden rounded-xl border border-slate-200/80 bg-white/75 px-2.5 py-1.5 text-xs font-semibold text-blue-700 transition hover:bg-blue-50 dark:border-slate-700 dark:bg-slate-800/80 dark:text-blue-300 dark:hover:bg-slate-800 sm:inline-flex"
            >
              {tr('Shared with me')}
            </a>
            <button
              type="button"
              className="grid h-8 w-8 place-items-center rounded-xl text-slate-500 transition hover:bg-slate-100 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800"
              disabled={loading}
              onClick={() => void refresh()}
              aria-label={tr('Refresh connections')}
            >
              <RefreshCcw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
            <Button
              type="button"
              size="sm"
              className="h-8 rounded-xl px-3 text-xs"
              onClick={() => { setAddInitialMode('direct'); setAddModalOpen(true); }}
            >
              <Plus size={13} className="mr-1" />
              {tr('Add node')}
            </Button>
          </div>
        </div>

        {error && (
          <p role="alert" className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 dark:border-red-500/40 dark:bg-red-950/40 dark:text-red-300">
            {error}
          </p>
        )}

        <MaintenanceRecoveryNotice recovery={maintenanceRecovery} />
        <ConnectionControlRecoveryNotice recovery={controlRecovery} />
        <LifecycleRecoveryNotice recovery={lifecycleRecovery} />

        {/* Master-Detail Split Layout */}
        <div className="mt-4">
          {loading && connectionsWithOwnerLabels.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-500 dark:text-slate-400">{tr('Loading connections…')}</p>
          ) : connectionsWithOwnerLabels.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-slate-300/80 bg-slate-50/70 px-6 py-10 text-center dark:border-slate-700 dark:bg-slate-900/40">
              <span className="grid h-10 w-10 place-items-center rounded-2xl bg-blue-600/12 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300">
                <Server size={20} />
              </span>
              <div className="max-w-md space-y-1">
                <p className="text-sm font-bold text-slate-900 dark:text-slate-100">{tr('Nodes & Runtimes')}</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {tr('No connections configured. Add a remote Connector to aggregate sessions from another environment.')}
                </p>
              </div>
              <Button type="button" size="sm" className="h-8 rounded-xl px-3.5 text-xs" onClick={() => { setAddInitialMode('direct'); setAddModalOpen(true); }}>
                <Plus size={13} className="mr-1" />
                {tr('Add node')}
              </Button>
            </div>
          ) : (
            <div className="grid items-start gap-4 lg:grid-cols-[minmax(19rem,23.5rem)_minmax(0,1fr)]">
              {/* Left Sidebar — Compact Node Selector */}
              <aside
                className={cn(
                  'aod-node-sidebar min-w-0 space-y-3',
                  mobileDetailOpen && selectedConn ? 'hidden lg:block' : 'block',
                )}
              >
                {/* Compact Search + Filters */}
                {connectionsWithOwnerLabels.length > 1 && (
                  <div className="space-y-2 rounded-2xl border border-slate-200/80 bg-slate-50/75 p-2.5 dark:border-slate-700/70 dark:bg-slate-900/55">
                    <div className="relative">
                      <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                      <Input
                        aria-label={tr('Filter connectors')}
                        placeholder={tr('Filter by name, URL, env or owner…')}
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.currentTarget.value)}
                        className="h-8 rounded-xl pl-7 pr-7 text-xs"
                      />
                      {searchQuery && (
                        <button
                          type="button"
                          aria-label={tr('Clear filter')}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                          onClick={() => setSearchQuery('')}
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap items-center gap-1" role="group" aria-label={tr('Filter by status')}>
                        {([
                          { id: 'all', label: tr('All') },
                          { id: 'enabled', label: tr('Healthy') },
                          { id: 'degraded', label: tr('Degraded') },
                          { id: 'disabled', label: tr('Disabled') },
                        ] as const).map((pill) => (
                          <button
                            key={pill.id}
                            type="button"
                            aria-pressed={statusFilter === pill.id}
                            onClick={() => setStatusFilter(pill.id)}
                            className={cn(
                              'rounded-lg px-2 py-0.5 text-[0.66rem] font-bold transition',
                              statusFilter === pill.id
                                ? 'bg-slate-900 text-white dark:bg-blue-600'
                                : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100 dark:bg-slate-800 dark:text-slate-300 dark:ring-slate-700',
                            )}
                          >
                            {pill.label}
                          </button>
                        ))}
                      </div>

                      <div
                        className="flex items-center gap-0.5 rounded-lg bg-white p-0.5 text-[0.64rem] font-bold ring-1 ring-slate-200 dark:bg-slate-800 dark:ring-slate-700"
                        role="tablist"
                        aria-label={tr('Group connectors by')}
                      >
                        {([
                          { id: 'environment', label: tr('By Env Pool') },
                          { id: 'owner', label: tr('By User') },
                          { id: 'kind', label: tr('By Mode') },
                        ] as const).map((g) => (
                          <button
                            key={g.id}
                            type="button"
                            role="tab"
                            aria-selected={groupBy === g.id}
                            onClick={() => setGroupBy(g.id)}
                            className={cn(
                              'rounded-md px-1.5 py-0.5 transition',
                              groupBy === g.id ? 'bg-blue-600 text-white' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700',
                            )}
                          >
                            {g.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {topology.groups.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-dashed border-slate-300/80 bg-slate-50/70 px-3.5 py-4 text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-400">
                    <span>{tr('No connectors match the current filter.')}</span>
                    <Button type="button" size="sm" variant="secondary" className="h-7 rounded-xl text-xs" onClick={() => { setSearchQuery(''); setStatusFilter('all'); }}>
                      {tr('Clear filter')}
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-3 lg:max-h-[calc(100dvh-18rem)] lg:overflow-y-auto lg:pr-1">
                    {topology.groups.map((group) => (
                      <div key={group.key} className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2 px-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <p className="truncate text-[0.66rem] font-black uppercase tracking-[0.12em] text-slate-500 dark:text-slate-400">
                              {group.label}
                            </p>
                            {group.failoverConnectionIds.length > 0 && (
                              <span className="shrink-0 rounded-full bg-blue-50 px-1.5 py-0.5 text-[0.58rem] font-bold text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">
                                {tr('HA Pool')}
                              </span>
                            )}
                          </div>
                          <span className="shrink-0 font-mono text-[0.62rem] font-semibold text-slate-400">
                            {group.connected}/{group.total}
                          </span>
                        </div>

                        <ul className="space-y-1.5">
                          {group.connections.map((conn) => {
                            const selected = selectedConn?.id === conn.id;
                            const badge = connectionStatusBadge(conn);
                            const isReverse = isReverseTunnelConnection(conn);
                            const healthScore = scoreConnectionHealth(conn);
                            const poolRole = group.total > 1
                              ? (group.primaryConnectionId === conn.id ? 'primary' : group.failoverConnectionIds.includes(conn.id) ? 'failover' : undefined)
                              : undefined;
                            const meta = nodeMetaById[conn.id];
                            const versionLabel = meta?.caps?.connector.version ?? meta?.selfUpdate?.currentVersion;
                            const hasUpdate = Boolean(
                              meta?.selfUpdate?.hasNewReleaseTag
                              || (typeof meta?.selfUpdate?.behindCount === 'number' && meta.selfUpdate.behindCount > 0),
                            );
                            const runtimeList = meta?.caps?.runtimes ? Object.entries(meta.caps.runtimes).filter(([, rt]) => rt.enabled || rt.ready) : [];

                            return (
                              <li key={conn.id}>
                                <button
                                  type="button"
                                  aria-current={selected ? 'true' : undefined}
                                  onClick={() => {
                                    setSelectedId(conn.id);
                                    setMobileDetailOpen(true);
                                  }}
                                  className={cn(
                                    'aod-node-card w-full rounded-xl border p-2.5 text-left transition',
                                    selected
                                      ? 'is-selected border-blue-500 bg-blue-50/75 shadow-xs ring-1 ring-blue-500/25 dark:border-blue-400 dark:bg-blue-950/40'
                                      : 'border-slate-200/80 bg-white/80 hover:border-blue-300 hover:bg-white dark:border-slate-700/70 dark:bg-slate-900/60 dark:hover:border-blue-500/50',
                                  )}
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-2">
                                      {conn.status === 'degraded'
                                        ? <WifiOff size={14} className="shrink-0 text-red-500" aria-hidden="true" />
                                        : <Wifi size={14} className={cn('shrink-0', conn.status === 'disabled' ? 'text-slate-400' : 'text-emerald-600 dark:text-emerald-400')} aria-hidden="true" />}
                                      <span className="truncate text-xs font-black text-slate-900 dark:text-slate-100">
                                        {envLabel(conn)}
                                      </span>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1">
                                      {hasUpdate && (
                                        <span
                                          className="h-2 w-2 rounded-full bg-amber-500"
                                          title={tr('Update available')}
                                        />
                                      )}
                                      <Badge variant={badge.variant} className={cn('px-1.5 py-0 text-[0.58rem]', badge.className)}>
                                        {tr(badge.labelKey)}
                                      </Badge>
                                    </div>
                                  </div>

                                  <div className="mt-1 flex items-center justify-between gap-2 text-[0.68rem] text-slate-500 dark:text-slate-400">
                                    <span className="truncate font-mono">{compactEndpoint(conn, tr('local connector'))}</span>
                                    <div className="flex shrink-0 items-center gap-1">
                                      {conn.hasCredential && <Lock size={10} className="text-emerald-600 dark:text-emerald-400" aria-hidden="true" />}
                                      <span className="font-mono text-[0.62rem] font-bold">{healthScore}%</span>
                                    </div>
                                  </div>

                                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                                    {versionLabel && (
                                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[0.6rem] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                                        {`v${versionLabel.replace(/^v/, '')}`}
                                      </span>
                                    )}
                                    {isReverse && (
                                      <span className="inline-flex items-center gap-0.5 rounded bg-indigo-50 px-1.5 py-0.5 text-[0.58rem] font-bold text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300">
                                        <ArrowLeftRight size={9} /> {tr('Reverse')}
                                      </span>
                                    )}
                                    {poolRole === 'primary' && (
                                      <span className="inline-flex items-center gap-0.5 rounded bg-emerald-50 px-1.5 py-0.5 text-[0.58rem] font-bold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                                        <Star size={9} /> {tr('Primary')}
                                      </span>
                                    )}
                                    {runtimeList.slice(0, 4).map(([rtId, rt]) => (
                                      <span
                                        key={rtId}
                                        className={cn(
                                          'rounded px-1.5 py-0.5 text-[0.58rem] font-semibold',
                                          rt.ready
                                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                                            : 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300',
                                        )}
                                      >
                                        {rtId}
                                      </span>
                                    ))}
                                  </div>

                                  {'error' in conn && conn.error && (
                                    <p className="mt-1.5 truncate rounded bg-red-50/90 px-1.5 py-0.5 text-[0.64rem] font-medium text-red-700 dark:bg-red-950/40 dark:text-red-300">
                                      {String(conn.error)}
                                    </p>
                                  )}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}

                {/* Compact Docker Sandboxes Entry */}
                {(dockerSandboxes.length > 0 || dockerEngine) && (
                  <div className="aod-sandbox-fleet rounded-2xl border border-emerald-200/80 bg-emerald-50/50 p-3 dark:border-emerald-500/30 dark:bg-emerald-950/20" data-docker-sandboxes-fleet>
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        className="inline-flex min-w-0 items-center gap-1.5 text-left text-xs font-black text-emerald-900 dark:text-emerald-200"
                        onClick={() => setSandboxesOpen((v) => !v)}
                        aria-expanded={sandboxesOpen}
                      >
                        <Box size={14} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
                        <span className="truncate">{tr('Docker Sandboxes')}</span>
                        <Badge variant={dockerSandboxes.length > 0 ? 'running' : 'muted'} className="px-1.5 py-0 text-[0.6rem]">
                          {dockerEngine?.activeSandboxes ?? dockerSandboxes.length}
                        </Badge>
                        {sandboxesOpen ? <ChevronUp size={13} className="shrink-0 opacity-70" /> : <ChevronDown size={13} className="shrink-0 opacity-70" />}
                      </button>
                      <Button
                        type="button"
                        size="sm"
                        className="h-7 shrink-0 rounded-lg bg-emerald-600 px-2 text-[0.68rem] text-white hover:bg-emerald-700"
                        onClick={() => { setAddInitialMode('docker-sandbox'); setAddModalOpen(true); }}
                      >
                        + {tr('New Sandbox')}
                      </Button>
                    </div>

                    {sandboxesOpen && (
                      <div className="mt-2.5 space-y-2 border-t border-emerald-200/70 pt-2.5 dark:border-emerald-500/25">
                        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[0.65rem]">
                          {dockerEngine && (
                            <span className="font-mono text-emerald-800 dark:text-emerald-300">
                              {dockerEngine.available
                                ? `Docker ${dockerEngine.version ?? 'Engine'}${dockerEngine.rootless ? ' (rootless)' : ''}`
                                : tr('Blueprint / Simulated Mode')}
                            </span>
                          )}
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 text-[0.65rem] font-bold text-emerald-700 hover:underline dark:text-emerald-300"
                            onClick={() => void refreshDockerSandboxes()}
                          >
                            <RefreshCcw size={10} /> {tr('Refresh')}
                          </button>
                        </div>

                        {dockerSandboxes.length === 0 ? (
                          <p className="text-[0.7rem] text-emerald-800/80 dark:text-emerald-300/80">
                            {tr("No ephemeral Docker sandboxes running. Click '+ New Sandbox' to launch an isolated Connector + Codex container.")}
                          </p>
                        ) : (
                          <ul className="space-y-2">
                            {dockerSandboxes.map((sbx) => {
                              const remainingMin = Math.max(0, Math.round(sbx.telemetry.remainingSeconds / 60));
                              const isActive = sbx.status === 'running' || sbx.status === 'simulated';
                              const showLogs = expandedSandboxLogId === sbx.id;
                              return (
                                <li key={sbx.id} className="rounded-xl border border-emerald-200/80 bg-white p-2.5 text-xs shadow-2xs dark:border-slate-700 dark:bg-slate-900">
                                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                                    <div className="flex min-w-0 items-center gap-1.5">
                                      <span className="truncate font-black text-slate-900 dark:text-slate-100">{sbx.name}</span>
                                      <Badge variant={isActive ? 'running' : 'muted'} className="text-[0.58rem]">{sbx.status}</Badge>
                                    </div>
                                    <span className="font-mono text-[0.62rem] font-semibold text-emerald-700 dark:text-emerald-300">{`TTL ${remainingMin}m`}</span>
                                  </div>
                                  <p className="mt-1 truncate font-mono text-[0.62rem] text-slate-500 dark:text-slate-400">
                                    {`${sbx.cpuLimit} vCPU · ${sbx.memoryLimitMb} MB · ${sbx.networkMode}`}
                                  </p>
                                  <div className="mt-2 flex flex-wrap items-center gap-1">
                                    <button
                                      type="button"
                                      className="rounded-lg bg-slate-100 px-2 py-0.5 text-[0.62rem] font-bold text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200"
                                      onClick={() => setExpandedSandboxLogId(showLogs ? undefined : sbx.id)}
                                    >
                                      {showLogs ? tr('Hide Logs') : tr('Audit & CLI')}
                                    </button>
                                    {isActive && (
                                      <button
                                        type="button"
                                        disabled={sandboxBusyId === sbx.id}
                                        className="rounded-lg bg-emerald-100 px-2 py-0.5 text-[0.62rem] font-bold text-emerald-800 hover:bg-emerald-200 disabled:opacity-50 dark:bg-emerald-950/60 dark:text-emerald-300"
                                        onClick={() => void handleRenewSandbox(sbx.id)}
                                      >
                                        {tr('+60m TTL')}
                                      </button>
                                    )}
                                    {isActive ? (
                                      <button
                                        type="button"
                                        disabled={sandboxBusyId === sbx.id}
                                        className="rounded-lg bg-red-50 px-2 py-0.5 text-[0.62rem] font-bold text-red-700 hover:bg-red-100 disabled:opacity-50 dark:bg-red-950/50 dark:text-red-300"
                                        onClick={() => void handleStopSandbox(sbx.id, false)}
                                      >
                                        {tr('Stop')}
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        disabled={sandboxBusyId === sbx.id}
                                        className="rounded-lg bg-slate-100 px-2 py-0.5 text-[0.62rem] font-bold text-slate-600 hover:bg-red-50 hover:text-red-700 disabled:opacity-50 dark:bg-slate-800 dark:text-slate-300"
                                        onClick={() => void handleStopSandbox(sbx.id, true)}
                                      >
                                        {tr('Remove')}
                                      </button>
                                    )}
                                  </div>
                                  {showLogs && (
                                    <div className="mt-2 space-y-1.5 border-t border-slate-100 pt-2 dark:border-slate-800">
                                      <pre className="max-h-24 overflow-auto rounded-lg bg-slate-900 p-2 font-mono text-[0.6rem] text-emerald-300">
                                        {sbx.dockerRunCommand}
                                      </pre>
                                      {sbx.logsTail.length > 0 && (
                                        <pre className="max-h-24 overflow-auto rounded-lg bg-slate-950 p-2 font-mono text-[0.6rem] text-slate-300">
                                          {sbx.logsTail.join('\n')}
                                        </pre>
                                      )}
                                    </div>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </aside>

              {/* Right Detail Workbench */}
              <div className={cn('min-w-0', !mobileDetailOpen ? 'hidden lg:block' : 'block')}>
                {selectedConn ? (
                  <NodeDetailWorkbench
                    key={`${maintenanceRecovery.scope}:${selectedConn.id}`}
                    conn={selectedConn}
                    users={users}
                    poolRole={selectedPoolRole}
                    cachedMeta={nodeMetaById[selectedConn.id]}
                    onMetaLoaded={handleMetaLoaded}
                    recovery={maintenanceRecovery}
                    controlRecovery={controlRecovery}
                    lifecycleRecovery={lifecycleRecovery}
                    onDelete={handleDelete}
                    onRename={handleRename}
                    onBackMobile={() => setMobileDetailOpen(false)}
                  />
                ) : (
                  <div className="rounded-2xl border border-dashed border-slate-300/80 bg-slate-50/60 px-6 py-12 text-center dark:border-slate-700 dark:bg-slate-900/40">
                    <p className="text-sm font-bold text-slate-800 dark:text-slate-100">{tr('Select a node to inspect')}</p>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      {tr('Choose a Connector from the list to inspect runtimes, host metrics, updates, and access controls.')}
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </Card>

      {addModalOpen && (
        <AddConnectionModal
          key={addInitialMode}
          initialTunnelMode={addInitialMode}
          onSave={handleSaved}
          onCancel={() => setAddModalOpen(false)}
          onSandboxLaunched={handleSandboxLaunched}
        />
      )}
    </div>
  );
}
