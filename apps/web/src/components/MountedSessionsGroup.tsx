import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ApiResponseError, openMountedSessions, recoveryEpoch, recoveryScope, subscribeRecoveryScope } from '../api';
import { useI18n } from '../lib/i18n';
import { Button } from './ui/button';

type Client = Awaited<ReturnType<typeof openMountedSessions>>;
type Page = Awaited<ReturnType<Client['messages']>>;

export function MountedSessionsGroup({ desktop = false }: { desktop?: boolean }) {
  const epoch = useSyncExternalStore(subscribeRecoveryScope, recoveryEpoch);
  return <Group key={epoch} desktop={desktop} />;
}

function Group({ desktop }: { desktop: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return <section className="px-2 py-1">
    <button type="button" className="min-h-11 w-full text-left text-sm font-semibold"
      aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? '− ' : '+ '}{t('Shared chats · read only')}
    </button>
    {open && <Directory desktop={desktop} />}
  </section>;
}

function Directory({ desktop }: { desktop: boolean }) {
  const { t } = useI18n();
  const [query, setQuery] = useState<{ after?: string }>({});
  const [page, setPage] = useState<Awaited<ReturnType<Client['directory']>>>();
  const [selected, select] = useState<string>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fail(false);
    setPage(undefined);
    select(undefined);
    void openMountedSessions(true).then(client => client.directory(controller.signal, query.after))
      .then(value => { if (!controller.signal.aborted) setPage(value); })
      .catch(() => { if (!controller.signal.aborted) fail(true); });
    return () => controller.abort();
  }, [query]);
  return <>
    <p role="status">{failed ? t('Shared chat unavailable. Refresh to check access.') :
      !page ? t('Loading shared chats…') : !page.sessions.length ? t('No shared chats available.') : null}</p>
    {page?.sessions.map(({ mountId, label }) => <div key={mountId}>
      <button type="button" aria-expanded={selected === mountId} className="min-h-11 w-full text-left text-sm"
        onClick={() => select(selected === mountId ? undefined : mountId)}>
        {label ?? t('Shared chat {id}', { id: mountId.slice(0, 8) })}
      </button>
      {desktop && <Button size="sm" variant="secondary" onClick={() => window.dispatchEvent(
        new CustomEvent('aod:open-mounted', { detail: { scope: recoveryScope(), id: mountId } }))}>{t('Open on my desktop')}</Button>}
      {selected === mountId && <Transcript id={mountId} />}
    </div>)}
    {page?.cursor && <Button onClick={() => setQuery({ after: page.cursor! })}>{t('Next shared page')}</Button>}
    <Button variant="ghost" onClick={() => setQuery({})}>{t('Refresh shared chats')}</Button>
    <Sharing onAccepted={() => setQuery({})} />
  </>;
}

function Sharing({ onAccepted }: { onAccepted: () => void }) {
  const { t } = useI18n();
  const [settings, setSettings] = useState<Awaited<ReturnType<Client['settings']>>>();
  const [revision, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void openMountedSessions(true).then(client => client.settings(signal))
      .then(value => { if (!signal.aborted) { setSettings(value); setUnavailable(false); } })
      .catch(() => { if (!signal.aborted) { setSettings(undefined); setUnavailable(true); } });
    return () => controller.abort();
  }, [revision]);
  useEffect(() => () => active.current?.abort(), []);
  async function change(action: (client: Client, signal: AbortSignal) => Promise<string>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setBusy(true);
    setNotice('');
    try {
      const message = await action(await openMountedSessions(true), signal);
      if (!signal.aborted) setNotice(message);
    } catch {
      if (!signal.aborted) setNotice(t('Could not confirm the change. Check sharing status before trying again.'));
    } finally {
      active.current = undefined;
      if (!signal.aborted) { setBusy(false); reload(n => n + 1); }
    }
  }
  const field = 'min-h-11 w-full rounded-lg border bg-transparent px-2';
  return <div className="space-y-2 break-words text-sm">
    <p role="status" className="select-text">{notice}</p>
    {unavailable && <p role="alert">{t('Sharing settings unavailable.')}</p>}
    {settings && <details className="break-all">
      <summary className="min-h-11 cursor-pointer">{t('My pairing details')}</summary>
      <p>{t('Hub ID')}: <code className="select-all">{settings.hub}</code></p>
      <p>{t('Member ID')}: <code className="select-all">{settings.subject}</code></p>
      {settings.node && <p>{t('Connector node ID')}: <code className="select-all">{settings.node}</code></p>}
    </details>}
    {settings?.publishers.length ? <form className="grid gap-2" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void change(async (client, signal) => {
        await client.accept(String(data.get('publisher')), String(data.get('invite')).trim(), signal);
        if (!signal.aborted) onAccepted();
        return t('Shared chat added.');
      });
    }}>
      <label>{t('Paired source')}<select className={field} name="publisher">
        {settings.publishers.map(name => <option key={name}>{name}</option>)}
      </select></label>
      <label>{t('Invitation ID')}<input name="invite" className={field} autoComplete="off" required maxLength={36} /></label>
      <Button disabled={busy}>{t('Accept invitation')}</Button>
    </form> : null}
    {settings?.recipients.map(peer => <details key={peer.binding} className="border-t py-2">
      <summary className="min-h-11 cursor-pointer">{t('Share read-only with {name}', { name: peer.binding })}</summary>
      <p className="break-all">{peer.subject} · {peer.hub}</p>
      <p>{t('Includes past and future conversation text until expiry or revocation.')}</p>
      <form className="my-2 grid gap-2" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void change(async (client, signal) => {
          const id = await client.offer(peer.binding, String(data.get('alias')), Number(data.get('hours')), signal);
          return t('Invitation ID') + ': ' + id;
        });
      }}>
        <select name="alias" aria-label={t('Chat to share')} required className={field}>
          {peer.aliases.map(alias => <option key={alias}>{alias}</option>)}
        </select>
        <select name="hours" aria-label={t('Sharing duration')} className={field}>
          <option value="1">{t('1 hour')}</option>
          <option value="24">{t('24 hours')}</option>
          <option value="168">{t('One week')}</option>
        </select>
        <Button disabled={busy || !peer.aliases.length}>{t('Create invitation')}</Button>
      </form>
      {peer.shares.map(share => <div className="border-t py-2" key={share.id}>
        <strong>{share.alias}</strong> · {share.accepted ? t('Invitation accepted') : t('Awaiting acceptance')}
        <p>{t('Shared until {time}', { time: new Date(share.expires).toLocaleString() })}</p>
        <code className="block select-all break-all">{share.id}</code>
        <Button disabled={busy} variant="secondary" onClick={() => {
          if (window.confirm(t('Revoke this grant?'))) void change(async (client, signal) => {
            await client.revoke(peer.binding, share.id, signal);
            return t('Revoked grant');
          });
        }}>{t('Revoke')}</Button>
      </div>)}
    </details>)}
    <Button disabled={busy} variant="ghost" onClick={() => { setNotice(''); reload(n => n + 1); }}>
      {t('Refresh sharing status')}
    </Button>
  </div>;
}

export function Transcript({ id, desktop = false }: { id: string; desktop?: boolean }) {
  const { t } = useI18n();
  const [refresh, setRefresh] = useState(0);
  const position = useRef<Page | undefined>(undefined);
  const [page, setPage] = useState<Page>();
  const [failed, fail] = useState(false);
  const [busy, loading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const clear = () => { position.current = undefined; setPage(undefined); };
    async function read() {
      if (document.hidden || signal.aborted) return;
      try {
        const client = await openMountedSessions(true);
        const previous = position.current;
        const value = await client.messages(id, signal, previous);
        if (signal.aborted || document.hidden) return;
        position.current = { ...value, messages: [...(previous?.messages ?? []), ...value.messages].slice(-100) };
        setPage(position.current);
        fail(false);
        timer = window.setTimeout(read, 5000);
      } catch (error) {
        if (signal.aborted) return;
        const reset = position.current && error instanceof ApiResponseError && error.status === 409;
        clear();
        if (reset) timer = window.setTimeout(read, 0);
        else fail(true);
      } finally { if (!signal.aborted) loading(false); }
    }
    function visibility() {
      if (document.hidden) { controller.abort(); window.clearTimeout(timer); clear(); }
      else setRefresh(n => n + 1);
    }
    document.addEventListener('visibilitychange', visibility);
    loading(true);
    void read();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [id, refresh]);
  return <div className={desktop ? 'h-full overflow-auto p-3 text-sm' : 'max-h-96 overflow-auto border-l-2 px-3 text-sm'} aria-busy={busy}>
    {desktop && <strong>{t('Shared chats · read only')}</strong>}
    {page?.messages.map(row => <article key={row.sequence} className="mb-3">
      <strong>{row.role === 'user' ? t('Participant') : t('Agent reply')}</strong>
      <p className="whitespace-pre-wrap break-words">{row.text}</p>
    </article>)}
    {failed ? <p role="alert">{t('Shared chat unavailable. Refresh to check access.')}</p>
      : busy ? <p role="status">{t('Loading shared chats…')}</p>
      : page && <Button onClick={() => setRefresh(n => n + 1)}>{t('Check for new messages')}</Button>}
  </div>;
}
