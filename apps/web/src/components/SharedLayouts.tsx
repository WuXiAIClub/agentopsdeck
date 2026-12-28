import { useEffect, useMemo, useRef, useState } from 'react';
import { json, recoveryScope } from '../api';
import { useI18n } from '../lib/i18n';
import { exportRawShape, importShape, type SharedShape } from '../lib/shared-layout';
import { isSessionPane, type SessionWorkspace } from '../lib/workspace-layout';
import { Button } from './ui/button';

type Version = { id: string; revision: number; name?: string };
type Target = { binding: string; label?: string; sessions: string[]; layouts: Version[] };
type IncomingLayout = Version & { content: SharedShape; pendingInvitations?: string[] };
type Directory = {
  outgoing: Target[];
  incoming: { binding: string; label?: string; offline?: boolean; layouts: IncomingLayout[] }[];
};
const base = '/api/hub/v1/federation';

const fieldCls = 'w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100';

export function SharedLayouts({ scope, workspace, activeName, onCopy }: {
  scope: string;
  workspace: SessionWorkspace;
  activeName?: string | undefined;
  onCopy(name: string, workspace: SessionWorkspace): boolean;
}) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<Directory>();
  const [error, setError] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [refresh, reload] = useState(0);

  // 1-click Share Deck composer state
  const [composerOpen, setComposerOpen] = useState(false);
  const [selectedBinding, setSelectedBinding] = useState('');
  const [deckName, setDeckName] = useState('');
  const [shareHours, setShareHours] = useState<0 | 1 | 24 | 168 | 720>(0);
  const [allowCollab, setAllowCollab] = useState(false);
  const [excludedKeys, setExcludedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [sessionTitles, setSessionTitles] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!composerOpen || recoveryScope() !== scope) return;
    const controller = new AbortController();
    void json<{ sessions?: Array<{ sessionKey: string; title: string; runtime: string }> }>(
      base + '/sharing/sessions',
      { signal: controller.signal, cache: 'no-store', timeoutMs: 5000 },
    ).then(res => {
      if (controller.signal.aborted) return;
      const map: Record<string, string> = {};
      for (const s of res.sessions ?? []) {
        map[s.sessionKey] = `[${s.runtime}] ${s.title}`;
      }
      setSessionTitles(map);
    }).catch(() => {});
    return () => controller.abort();
  }, [composerOpen, scope]);

  function paneTitle(sessionKey: string, idx: number): string {
    if (sessionTitles[sessionKey]) return sessionTitles[sessionKey]!;
    const colon = sessionKey.indexOf(':');
    if (colon > 0) {
      try {
        const b64 = sessionKey.slice(colon + 1).replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
        const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
        const decoded = new TextDecoder().decode(bytes);
        if (sessionTitles[decoded]) return sessionTitles[decoded]!;
        return decoded;
      } catch { /* ignore */ }
    }
    return sessionKey || `${t('Card')} #${idx + 1}`;
  }

  const [seen, mark] = useState<Record<string, number>>(() => {
    try { return JSON.parse(localStorage.getItem('aod.layout-versions:' + scope) ?? '{}') ?? {}; }
    catch { return {}; }
  });

  const sessionPanes = useMemo(
    () => workspace.panes.filter(isSessionPane),
    [workspace.panes],
  );

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function load() {
      if (signal.aborted || recoveryScope() !== scope) return;
      try {
        const result = await json<Directory>(base + '/layouts', { signal, cache: 'no-store', timeoutMs: 7000 });
        if (!signal.aborted && recoveryScope() === scope) {
          setCatalog(result);
          setError(false);
          if (result.outgoing.length && !selectedBinding) {
            setSelectedBinding(result.outgoing[0]!.binding);
          }
        }
      } catch {
        if (!signal.aborted) { setError(true); setCatalog(undefined); }
      }
      if (!signal.aborted) timer = window.setTimeout(load, 30000);
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [scope, refresh, selectedBinding]);

  async function shareDeck(peer: Target, version?: Version) {
    if (writing.current || scope !== recoveryScope()) return;
    const included = new Set(sessionPanes.map(p => p.sessionKey).filter(k => !excludedKeys.has(k)));
    const content = exportRawShape(workspace, included);
    const trimmedName = (deckName.trim() || version?.name || activeName || t('Shared card deck')).slice(0, 80);
    writing.current = true;
    setBusy(true);
    setError(false);
    setNotice('');
    try {
      const res = await json<{
        id: string; revision: number; name?: string; grantedCount: number; reusedCount: number; skippedRefs?: string[];
      }>(base + '/sharing/' + encodeURIComponent(peer.binding) + '/share-deck', {
        method: 'POST',
        body: JSON.stringify({
          ...(version ? { id: version.id, revision: version.revision } : { id: 'new', revision: 0 }),
          name: trimmedName,
          hours: shareHours,
          allowParticipation: allowCollab,
          content,
        }),
        timeoutMs: 10000,
      });
      setComposerOpen(false);
      const skippedCount = res.skippedRefs?.length ?? 0;
      setNotice(skippedCount > 0
        ? t('Shared "{name}" ({granted} new, {reused} reused, {skipped} skipped non-local)', {
          name: res.name || trimmedName,
          granted: String(res.grantedCount),
          reused: String(res.reusedCount),
          skipped: String(skippedCount),
        })
        : t('Shared "{name}" ({granted} new, {reused} reused)', {
          name: res.name || trimmedName,
          granted: String(res.grantedCount),
          reused: String(res.reusedCount),
        }));
    } catch {
      setError(true);
    } finally {
      writing.current = false;
      setBusy(false);
      reload(n => n + 1);
    }
  }

  async function revokeLayout(peer: Target, version: Version) {
    if (writing.current || scope !== recoveryScope()) return;
    if (!window.confirm(t('Stop sharing this layout?'))) return;
    writing.current = true;
    setBusy(true);
    setError(false);
    setNotice('');
    try {
      await json(base + '/sharing/' + encodeURIComponent(peer.binding) + '/layouts/' + version.id + '/' + version.revision, {
        method: 'POST',
        body: JSON.stringify({ content: null }),
        timeoutMs: 8000,
      });
    } catch {
      setError(true);
    } finally {
      writing.current = false;
      setBusy(false);
      reload(n => n + 1);
    }
  }

  async function acceptAndOpen(source: { binding: string; label?: string }, row: IncomingLayout) {
    if (writing.current || scope !== recoveryScope()) return;
    const key = source.binding + ':' + row.id;
    const displayName = row.name || `${source.label || source.binding} · ${row.id.slice(0, 8)} v${row.revision}`;
    const pending = row.pendingInvitations ?? [];
    if (!pending.length) {
      try {
        const fed = { binding: source.binding, ...(source.label ? { publisherLabel: source.label } : {}) };
        if (!onCopy(displayName, importShape(row.content, fed))) return;
        const next = { ...seen, [key]: row.revision };
        mark(next);
        localStorage.setItem('aod.layout-versions:' + scope, JSON.stringify(next));
      } catch {
        setError(true);
      }
      return;
    }

    writing.current = true;
    setBusy(true);
    setError(false);
    setNotice('');
    try {
      await Promise.all(pending.map(invId =>
        json(base + '/publishers/' + encodeURIComponent(source.binding) + '/invitations/' + invId + '/accept', {
          method: 'POST',
          timeoutMs: 10000,
        }),
      ));
      const refreshed = await json<Directory>(base + '/layouts', { cache: 'no-store', timeoutMs: 8000 });
      if (recoveryScope() !== scope) return;
      setCatalog(refreshed);
      const updatedSource = refreshed.incoming.find(s => s.binding === source.binding);
      const updatedRow = updatedSource?.layouts.find(l => l.id === row.id) ?? row;
      const fed = { binding: source.binding, ...(source.label ? { publisherLabel: source.label } : {}) };
      if (!onCopy(displayName, importShape(updatedRow.content, fed))) return;
      const next = { ...seen, [key]: updatedRow.revision };
      mark(next);
      localStorage.setItem('aod.layout-versions:' + scope, JSON.stringify(next));
    } catch {
      setError(true);
    } finally {
      writing.current = false;
      setBusy(false);
      reload(n => n + 1);
    }
  }

  const disabled = busy || workspace.panes.length === 0 || workspace.panes.length > 16;
  const targetPeer = catalog?.outgoing.find(p => p.binding === selectedBinding) ?? catalog?.outgoing[0];

  return <section className="shared-layouts-section grid gap-2 border-t border-slate-200/80 px-1 py-2 text-sm dark:border-slate-700/70">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('Shared layouts')}</strong>
      {catalog?.outgoing.length ? (
        <Button
          size="sm"
          variant={composerOpen ? 'secondary' : 'primary'}
          disabled={disabled}
          onClick={() => {
            if (!composerOpen) {
              setDeckName(activeName || t('Shared card deck'));
              setExcludedKeys(new Set());
            }
            setComposerOpen(v => !v);
          }}
        >
          {composerOpen ? t('Cancel') : t('Share current cards')}
        </Button>
      ) : null}
    </div>

    {error && <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">{t('Could not confirm the change. Check sharing status before trying again.')}</p>}
    {notice && <p role="status" className="text-xs text-emerald-700 dark:text-emerald-300">{notice}</p>}

    {composerOpen && targetPeer && (
      <div className="grid gap-2 rounded-lg border border-blue-200/80 bg-blue-50/40 p-2.5 text-xs dark:border-blue-800/60 dark:bg-blue-950/30">
        <label className="grid gap-1">
          <span className="font-medium text-slate-700 dark:text-slate-200">{t('Deck name')}</span>
          <input
            name="shared-deck-name"
            className={fieldCls}
            maxLength={80}
            value={deckName}
            onChange={e => setDeckName(e.target.value)}
            placeholder={t('Shared card deck')}
          />
        </label>
        {catalog!.outgoing.length > 1 && (
          <label className="grid gap-1">
            <span className="font-medium text-slate-700 dark:text-slate-200">{t('Share with')}</span>
            <select
              name="shared-deck-target"
              className={fieldCls}
              value={targetPeer.binding}
              onChange={e => setSelectedBinding(e.target.value)}
            >
              {catalog!.outgoing.map(p => (
                <option key={p.binding} value={p.binding}>{p.label ? `${p.label} (${p.binding})` : p.binding}</option>
              ))}
            </select>
          </label>
        )}
        {sessionPanes.length > 0 && (
          <div className="grid gap-1">
            <span className="font-medium text-slate-700 dark:text-slate-200">
              {t('Included cards ({selected}/{total})', {
                selected: String(sessionPanes.filter(p => !excludedKeys.has(p.sessionKey)).length),
                total: String(sessionPanes.length),
              })}
            </span>
            <div className="grid max-h-28 gap-1 overflow-y-auto rounded border border-slate-200/80 bg-white/70 p-1.5 dark:border-slate-700/70 dark:bg-slate-900/60">
              {sessionPanes.map((pane, idx) => {
                const checked = !excludedKeys.has(pane.sessionKey);
                return (
                  <label key={pane.id} className="flex cursor-pointer items-center gap-1.5 truncate">
                    <input
                      type="checkbox"
                      name={`shared-deck-card-${pane.id}`}
                      checked={checked}
                      onChange={e => {
                        const next = new Set(excludedKeys);
                        if (e.target.checked) next.delete(pane.sessionKey);
                        else next.add(pane.sessionKey);
                        setExcludedKeys(next);
                      }}
                    />
                    <span className="truncate">{paneTitle(pane.sessionKey, idx)}</span>
                  </label>
                );
              })}
            </div>
          </div>
        )}
        <div className="grid gap-2">
          <label className="grid gap-1">
            <span className="font-medium text-slate-700 dark:text-slate-200">{t('Sharing duration')}</span>
            <select
              name="shared-deck-hours"
              className={fieldCls}
              value={shareHours}
              onChange={e => setShareHours(Number(e.target.value) as 0 | 1 | 24 | 168 | 720)}
            >
              <option value={0}>{t('Permanent (until revoked)')}</option>
              <option value={720}>{t('30 days')}</option>
              <option value={168}>{t('One week')}</option>
              <option value={24}>{t('24 hours')}</option>
              <option value={1}>{t('1 hour')}</option>
            </select>
          </label>
          <label className="flex cursor-pointer items-center gap-2 py-0.5">
            <input
              type="checkbox"
              name="shared-deck-collab"
              checked={allowCollab}
              onChange={e => setAllowCollab(e.target.checked)}
            />
            <span>{t('Allow chatting together')}</span>
          </label>
        </div>
        <Button size="sm" className="shared-layouts-full" disabled={disabled} onClick={() => void shareDeck(targetPeer)}>
          {t('Share now to {name}', { name: targetPeer.label || targetPeer.binding })}
        </Button>
      </div>
    )}

    {catalog?.incoming.map(source => <div key={source.binding} className="grid gap-1.5">
      {source.offline && <p className="text-xs text-slate-500">{source.label || source.binding} · {t('Sharing settings unavailable.')}</p>}
      {source.layouts.map(row => {
        const key = source.binding + ':' + row.id;
        const sourceLabel = source.label || source.binding;
        const title = row.name || `${sourceLabel} · ${row.id.slice(0, 8)}`;
        const pendingCount = row.pendingInvitations?.length ?? 0;
        const activeCount = row.content.slots.filter(s => !!s.ref || !!s.card).length + pendingCount;
        const emptyCount = Math.max(0, row.content.slots.length - activeCount);
        return <div key={key} className="grid gap-1 rounded-md border border-slate-200/80 bg-white/70 p-2 text-xs dark:border-slate-700/70 dark:bg-slate-900/50">
          <div className="flex items-center justify-between gap-1">
            <strong className="truncate">{title}</strong>
            <span className="shrink-0 text-[11px] text-slate-500">{`v${row.revision}`}</span>
          </div>
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            {sourceLabel} · {t('{count} cards', { count: String(activeCount) })}
            {pendingCount > 0 ? ` · ${t('{count} to accept', { count: String(pendingCount) })}` : ''}
            {emptyCount > 0 ? ` · ${t('{count} empty slots', { count: String(emptyCount) })}` : ''}
          </span>
          {!!seen[key] && seen[key]! < row.revision && <strong className="text-blue-600 dark:text-blue-400">{t('New layout version available')}</strong>}
          <Button size="sm" className="shared-layouts-full" variant={pendingCount > 0 ? 'primary' : 'secondary'} disabled={busy} onClick={() => void acceptAndOpen(source, row)}>
            {pendingCount > 0 ? t('Accept & open all') : t('Open as personal copy')}
          </Button>
        </div>;
      })}
    </div>)}

    {catalog?.outgoing.map(peer => peer.layouts.length > 0 ? <div className="grid gap-1 text-xs" key={peer.binding}>
      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
        {t('Shared to {name}', { name: peer.label || peer.binding })}
      </span>
      {peer.layouts.map(row => <div key={row.id} className="flex flex-wrap items-center justify-between gap-1 rounded border border-slate-200/70 px-2 py-1 dark:border-slate-700/70">
        <span className="min-w-0 truncate font-medium">
          {row.name || row.id.slice(0, 8)} <span className="text-slate-400">{`v${row.revision}`}</span>
        </span>
        <div className="flex items-center gap-1">
          <Button size="sm" variant="secondary" disabled={disabled} onClick={() => void shareDeck(peer, row)}>
            {t('Sync current cards')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void revokeLayout(peer, row)}>
            {t('Revoke')}
          </Button>
        </div>
      </div>)}
    </div> : null)}

    <Button size="sm" className="shared-layouts-full" variant="ghost" disabled={busy} onClick={() => { setError(false); reload(n => n + 1); }}>
      {t('Refresh sharing status')}
    </Button>
  </section>;
}
