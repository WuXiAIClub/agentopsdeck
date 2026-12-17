import { useEffect, useRef, useState } from 'react';
import { json, recoveryScope } from '../api';
import { useI18n } from '../lib/i18n';
import { exportShape, importShape, type SharedShape } from '../lib/shared-layout';
import type { SessionWorkspace } from '../lib/workspace-layout';
import { Button } from './ui/button';

type Version = { id: string; revision: number };
type Target = { binding: string; sessions: string[]; layouts: Version[] };
type Directory = { outgoing: Target[]; incoming: { binding: string; offline?: boolean;
  layouts: (Version & { content: SharedShape })[] }[] };
const base = '/api/hub/v1/federation';

export function SharedLayouts({ scope, workspace, onCopy }: {
  scope: string; workspace: SessionWorkspace; onCopy(name: string, workspace: SessionWorkspace): boolean;
}) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<Directory>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [refresh, reload] = useState(0);
  const [seen, mark] = useState<Record<string, number>>(() => {
    try { return JSON.parse(localStorage.getItem('aod.layout-versions:' + scope) ?? '{}') ?? {}; }
    catch { return {}; }
  });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function load() {
      if (signal.aborted || recoveryScope() !== scope) return;
      try {
        const result = await json<Directory>(base + '/layouts', { signal, cache: 'no-store', timeoutMs: 7000 });
        if (!signal.aborted && recoveryScope() === scope) setCatalog(result);
      } catch {
        if (!signal.aborted) { setError(true); setCatalog(undefined); }
      }
      if (!signal.aborted) timer = window.setTimeout(load, 30000);
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [scope, refresh]);

  async function publish(peer: Target, version?: Version, revoke = false) {
    if (writing.current || scope !== recoveryScope()) return;
    const content = revoke ? null : exportShape(workspace, peer.sessions);
    if (!window.confirm(revoke ? t('Stop sharing this layout?') :
      t('Publish this arrangement to {name}? {count} panes will be empty. No chat access is granted.',
        { name: peer.binding, count: content!.slots.filter(s => !s.ref).length }))) return;
    writing.current = true;
    setBusy(true);
    setError(false);
    try {
      await json(base + '/sharing/' + encodeURIComponent(peer.binding) + '/layouts/' + (version?.id ?? 'new')
        + '/' + (version?.revision ?? 0), { method: 'POST', body: JSON.stringify({ content }), timeoutMs: 8000 });
    } catch { setError(true); }
    finally {
      writing.current = false;
      setBusy(false);
      reload(n => n + 1);
    }
  }
  const disabled = busy || workspace.panes.length === 0 || workspace.panes.length > 16;
  return <section className="grid gap-2 border-t p-2 text-sm">
    <strong>{t('Shared layouts')}</strong>
    {error && <p role="alert">{t('Could not confirm the change. Check sharing status before trying again.')}</p>}
    {catalog?.incoming.map(source => <div key={source.binding}>
      {source.offline && <p>{source.binding} · {t('Sharing settings unavailable.')}</p>}
      {source.layouts.map(row => {
        const key = source.binding + ':' + row.id;
        const name = source.binding + ' · ' + row.id.slice(0, 8) + ' v' + row.revision;
        return <div key={key} className="grid gap-1 py-1">
          <span>{name} · {t('{count} empty slots', { count: row.content.slots.filter(s => !s.ref).length })}</span>
          {!!seen[key] && seen[key]! < row.revision && <strong>{t('New layout version available')}</strong>}
          <Button size="sm" disabled={busy} onClick={() => {
            try {
              if (recoveryScope() !== scope || !onCopy(name, importShape(row.content))) return;
              const next = { ...seen, [key]: row.revision };
              mark(next);
              localStorage.setItem('aod.layout-versions:' + scope, JSON.stringify(next));
            } catch { setError(true); }
          }}>{t('Open as personal copy')}</Button>
        </div>;
      })}
    </div>)}
    {catalog?.outgoing.map(peer => <div className="grid gap-1" key={peer.binding}>
      <Button size="sm" variant="secondary" disabled={disabled} onClick={() => void publish(peer)}>
        {t('Publish current layout to {name}', { name: peer.binding })}
      </Button>
      {peer.layouts.map(row => <div key={row.id} className="flex flex-wrap items-center gap-1">
        <span>{row.id.slice(0, 8)} · {t('Version {number}', { number: row.revision })}</span>
        <Button size="sm" disabled={disabled} onClick={() => void publish(peer, row)}>{t('Publish new version')}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void publish(peer, row, true)}>{t('Revoke')}</Button>
      </div>)}
    </div>)}
    <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setError(false); reload(n => n + 1); }}>
      {t('Refresh sharing status')}
    </Button>
  </section>;
}
