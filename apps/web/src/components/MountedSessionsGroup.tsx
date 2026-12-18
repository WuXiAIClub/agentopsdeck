import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ApiResponseError, openMountedSessions, recoveryEpoch, recoveryScope, subscribeRecoveryScope } from '../api';
import { useI18n } from '../lib/i18n';
import { mountedReads } from '../lib/mounted-reads';
import { Button } from './ui/button';

type Client = Awaited<ReturnType<typeof openMountedSessions>>;
type Page = Awaited<ReturnType<Client['messages']>>;

export function MountedSessionsGroup({ desktop = false, search = '' }: { desktop?: boolean; search?: string }) {
  const epoch = useSyncExternalStore(subscribeRecoveryScope, recoveryEpoch);
  return <Group key={epoch} desktop={desktop} search={search.trim()} />;
}

function Group({ desktop, search }: { desktop: boolean; search: string }) {
  const { t } = useI18n();
  const [expanded, setOpen] = useState(false);
  const [collapsedSearch, collapse] = useState('');
  const open = search ? collapsedSearch !== search : expanded;
  return <section className="px-2 py-1">
    <button type="button" className="min-h-11 w-full text-left text-sm font-semibold"
      aria-expanded={open} onClick={() => search ? collapse(open ? search : '') : setOpen(!open)}>
      {open ? '− ' : '+ '}{t('Shared conversations')}
    </button>
    {open && <Directory key={search} desktop={desktop} search={search} />}
  </section>;
}

function Directory({ desktop, search }: { desktop: boolean; search: string }) {
  const { t } = useI18n();
  const [query, setQuery] = useState<{ after?: string }>({});
  const [page, setPage] = useState<Awaited<ReturnType<Client['directory']>>>();
  const [selected, select] = useState<string>();
  const leaving = useRef<AbortController | undefined>(undefined);
  const [busy, pending] = useState(false);
  useEffect(() => () => leaving.current?.abort(), []);
  const [hidden, setHidden] = useState(false);
  async function toggleVisibility(id: string) {
    if (leaving.current) return;
    const controller = new AbortController();
    leaving.current = controller;
    pending(true);
    try {
      const client = await openMountedSessions(true);
      await client.visibility(id, !hidden, controller.signal);
      if (!controller.signal.aborted) setQuery({});
    } catch { if (!controller.signal.aborted) fail(true); }
    finally { leaving.current = undefined; if (!controller.signal.aborted) pending(false); }
  }
  async function leave(id: string) {
    if (leaving.current || !window.confirm(t('Leave all sources of this shared chat? You will need a new invitation.'))) return;
    const controller = new AbortController();
    leaving.current = controller;
    pending(true);
    try {
      const client = await openMountedSessions(true);
      await client.leave(id, controller.signal);
      if (!controller.signal.aborted) {
        window.dispatchEvent(new CustomEvent('aod:mount-left', { detail: { id, epoch: recoveryEpoch() } }));
        setQuery({});
        if (typeof BroadcastChannel !== 'undefined') {
          const channel = new BroadcastChannel('aod:mount-left');
          channel.postMessage(id);
          channel.close();
        }
      }
    } catch { if (!controller.signal.aborted) fail(true); }
    finally { leaving.current = undefined; if (!controller.signal.aborted) pending(false); }
  }
  const [failed, fail] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fail(false);
    setPage(undefined);
    select(undefined);
    const timer = window.setTimeout(() => {
      void openMountedSessions(true).then(async client => {
        let result = await client.directory(controller.signal, query.after, search, hidden);
        for (let n = 1; n < 5 && search.trim() && !result.sessions.length && result.cursor; n++) {
          controller.signal.throwIfAborted();
          result = await client.directory(controller.signal, result.cursor, search, hidden);
        }
        return result;
      })
      .then(value => { if (!controller.signal.aborted) setPage(value); })
      .catch(() => { if (!controller.signal.aborted) fail(true); });
    }, search ? 250 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, search, hidden]);
  return <>
    <Button variant="ghost" disabled={busy} onClick={() => { setHidden(!hidden); setQuery({}); }}>
      {hidden ? t('Show visible chats') : t('Show hidden chats')}
    </Button>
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
      {selected === mountId && <Button variant="ghost" disabled={busy} onClick={() => void toggleVisibility(mountId)}>
        {hidden ? t('Restore to my list') : t('Hide from my list')}
      </Button>}
      {selected === mountId && <Button variant="ghost" disabled={busy} onClick={() => void leave(mountId)}>
        {t('Leave shared chat')}
      </Button>}
    </div>)}
    {page?.cursor && <Button onClick={() => setQuery({ after: page.cursor! })}>{t('Next shared page')}</Button>}
    <Button variant="ghost" onClick={() => setQuery({})}>{t('Refresh shared chats')}</Button>
    {!search && <Sharing onAccepted={() => setQuery({})} />}
  </>;
}

function Sharing({ onAccepted }: { onAccepted: () => void }) {
  const { t } = useI18n();
  const [settings, setSettings] = useState<Awaited<ReturnType<Client['settings']>>>();
  const [revision, reload] = useState(0);
  const [before, setBefore] = useState(0);
  const [inventory, setInventory] = useState<Awaited<ReturnType<Client['creationPage']>>>();
  const [created, setCreated] = useState<string>();
  const [manage, setManage] = useState(false);
  const [inventoryError, setInventoryError] = useState(false);
  useEffect(() => {
    if (!manage) return;
    const controller = new AbortController();
    const { signal } = controller;
    setInventory(undefined);
    setInventoryError(false);
    void openMountedSessions(true).then(client => client.creationPage(before, signal))
      .then(page => { if (!signal.aborted) setInventory(page); })
      .catch(() => { if (!signal.aborted) setInventoryError(true); });
    return () => controller.abort();
  }, [manage, before, revision]);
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
  function issue(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const contacts = data.getAll('contacts').map(String);
    if (!contacts.length || contacts.length > 32) { setNotice(t('Choose 1 to 32 contacts.')); return; }
    const profile = String(data.get('profile'));
    const hours = Number(data.get('duration'));
    const selected = settings?.recipients.filter(peer => contacts.includes(peer.binding)) ?? [];
    if (selected.length !== contacts.length || !window.confirm(t('Issue one invitation per contact?') + '\n' +
      profile + '\n' + selected.map(peer => [peer.subject, peer.binding, peer.hub].join(' · ')).join('\n'))) return;
    void change(async (client, signal) => {
      const count = await client.issueCreation(contacts, profile, hours, signal);
      if (!signal.aborted) setBefore(0);
      return t('Invitations issued: {count}', { count });
    });
  }
  function redeem(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setCreated(undefined);
    void change(async (client, signal) => {
      const mount = await client.redeemCreation(String(data.get('source')), String(data.get('code')).trim(), signal);
      if (!mount) return t('Creation unconfirmed. Check with the owner before requesting another invitation.');
      if (!signal.aborted) { setCreated(mount); onAccepted(); }
      return t('New conversation added to your Hub.');
    });
  }
  function retire(event: React.MouseEvent<HTMLButtonElement>) {
    const id = event.currentTarget.value;
    if (!window.confirm(t('Withdraw access? This does not delete a created conversation.'))) return;
    void change(async (client, signal) => {
      await client.revokeCreation(id, signal);
      return t('Revoked grant');
    });
  }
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
    {settings?.publishers.length ? <details>
      <summary>{t('Create from an invitation')}</summary>
      <form className="grid gap-2" onSubmit={redeem}>
        <label>{t('Paired source')}<select name="source" className={field}>
          {settings.publishers.map(name => <option key={name}>{name}</option>)}
        </select></label>
        <label>{t('Creation invitation ID')}<input name="code" autoComplete="off" className={field} required maxLength={36} /></label>
        <Button disabled={busy}>{t('Create or recover conversation')}</Button>
      </form>
      {created && <Transcript key={created} id={created} />}
    </details> : null}
    {settings?.node && <details onToggle={event => setManage(event.currentTarget.open)}>
      <summary>{t('Creation invitations')}</summary>
      {inventoryError && <p role="alert">{t('Sharing settings unavailable.')}</p>}
      {manage && !inventory && !inventoryError && <p role="status">{t('Loading shared chats…')}</p>}
      {inventory && (inventory.profiles.length ? <form className="grid gap-2" onSubmit={issue}>
        <label>{t('Isolated profile')}<select name="profile" className={field}>
          {inventory.profiles.map(name => <option key={name}>{name}</option>)}
        </select></label>
        <fieldset><legend>{t('Choose 1 to 32 contacts.')}</legend>
          <label>{t('Replace selection by Hub')}
            <select className={field} value="" onChange={event => {
              const hub = event.currentTarget.value;
              const boxes = event.currentTarget.form?.querySelectorAll<HTMLInputElement>('input[name="contacts"]');
              boxes?.forEach(box => { box.checked = hub === 'h:' + box.dataset.hub ||
                (!!box.dataset.group && hub === 'g:' + box.dataset.group); });
            }}>
              <option value="" disabled>{t('Choose a Hub')}</option>
              <option value=" ">{t('Clear selection')}</option>
              {[...new Set(settings.recipients.map(peer => peer.hub))].map(hub => {
                const count = settings.recipients.filter(peer => peer.hub === hub).length;
                return <option key={hub} value={'h:' + hub} disabled={count > 32}>{hub} ({count})</option>;
              })}
              {[...new Set(settings.recipients.map(peer => peer.group).filter(Boolean))].map(group => {
                const count = settings.recipients.filter(peer => peer.group === group).length;
                return <option key={group} value={'g:' + group} disabled={count > 32}>{t('Contact group')} · {group} ({count})</option>;
              })}
            </select>
          </label>
          {settings.recipients.map(peer => <label key={JSON.stringify([peer.hub, peer.subject, peer.binding])} className="block break-all">
            <input type="checkbox" name="contacts" data-group={peer.group} data-hub={peer.hub} value={peer.binding} /> {peer.subject} · {peer.binding} · {peer.hub} {peer.group}
          </label>)}
        </fieldset>
        <label>{t('Sharing duration')}<select name="duration" className={field}>
          <option value="1">{t('1 hour')}</option><option value="24">{t('24 hours')}</option>
        </select></label>
        <p>{t('Each invitation creates one new conversation. Reading ends at expiry. Sending requires separate permission.')}</p>
        <Button disabled={busy || !settings.recipients.length}>{t('Issue invitations')}</Button>
      </form> : <p>{t('Isolated execution unavailable')}</p>)}
      {inventory?.offers.map(row => <article key={row.id} className="border-t py-2 break-all">
        <strong>{row.subject} · {row.binding} · {row.profile}</strong>
        <p>{row.hub}</p>
        <p>{row.status === 'active' ? t('Active invitation') : row.status === 'expired' ? t('Invitation expired')
          : row.status === 'revoked' ? t('Revoked grant') : t('Isolated execution unavailable')} · {' '}
          {row.outcome === 'created' ? t('Conversation created') : row.outcome === 'unknown' ? t('Creation unconfirmed') : t('Unused invitation')}</p>
        <p>{t('Shared until {time}', { time: new Date(row.expires).toLocaleString() })}</p>
        <code className="block select-all">{row.id}</code>
        {(row.status === 'active' || row.status === 'unavailable') && <Button variant="secondary"
          value={row.id} onClick={retire} disabled={busy}>{t('Revoke')}</Button>}
      </article>)}
      {inventory?.next && <Button disabled={busy} onClick={() => setBefore(inventory.next!)}>{t('Older invitations')}</Button>}
      {before > 0 && <Button disabled={busy} onClick={() => setBefore(0)}>{t('Latest invitations')}</Button>}
    </details>}
    {settings && [...new Set(settings.recipients.map(peer => peer.hub))].map(hub => {
      const members = settings.recipients.filter(peer => peer.hub === hub);
      return <Button key={hub} disabled={busy} variant="secondary" onClick={() => {
        const warning = [hub, ...members.map(peer => peer.subject + ' · ' + peer.binding + ' (' + peer.shares.length + ')'),
          t('Permanently disconnect these pairings? Chat access, layouts and creation will stop. Reconnecting requires new pairing IDs.')];
        if (!window.confirm(warning.join('\n'))) return;
        void change(async (client, signal) => {
          await client.disconnect(hub, members.map(peer => JSON.stringify([peer.binding, peer.subject])), signal);
          return t('Sharing disconnected');
        });
      }}>{t('Disconnect sharing')} · {hub}</Button>;
    })}
    {settings?.recipients.flatMap(peer => [peer.subject, null].map(subject => {
      const recipients = settings.recipients.filter(row => row.hub === peer.hub &&
        (subject === null || row.subject === subject));
      if (recipients[0] !== peer) return null;
      const rows = recipients.flatMap(row => row.shares.map(share => ({ row, share })));
      if (!rows.length) return null;
      const title = subject === null ? t('Withdraw chat invitations for Hub') : t('Withdraw chat invitations for member');
      return <Button key={JSON.stringify([peer.hub, subject])} variant="secondary" disabled={busy || rows.length > 1000}
        onClick={() => {
          if (!window.confirm([title, peer.hub, ...rows.map(({ row, share }) =>
            [row.subject, row.binding, share.alias, share.id].join(' · ')),
            t('Creation permissions and published layouts are separate.')].join('\n'))) return;
          void change(async (client, signal) => {
            await client.withdraw(peer.hub, subject, rows.map(item => item.share.id), signal);
            return t('Revocations confirmed: {confirmed}/{total}', { confirmed: String(rows.length), total: String(rows.length) });
          });
        }}>{title} · {subject ?? peer.hub} ({rows.length})</Button>;
    }))}
    {settings?.recipients.map(peer => <details key={peer.binding} className="border-t py-2">
      <summary className="min-h-11 cursor-pointer">{t('Share read-only with {name}', { name: peer.binding })}</summary>
      <p className="break-all">{peer.subject} · {peer.hub}</p>
      <form key={JSON.stringify([settings.subject, peer.hub, peer.subject, peer.group])} onSubmit={event => {
        event.preventDefault();
        const group = String(new FormData(event.currentTarget).get('group')).trim();
        void change(async (client, signal) => {
          await client.saveContact(peer, group, signal);
          return t('Contact list updated.');
        });
      }}>
        <label>{t('Contact group')}<input className={field} name="group" maxLength={64} defaultValue={peer.group} /></label>
        <p>{t('Clear the group to remove this contact without changing access.')}</p>
        <Button disabled={busy}>{t('Save contact')}</Button>
      </form>
      {peer.shares.length > 1 && <Button disabled={busy} variant="secondary" onClick={() => {
        const shares = peer.shares;
        if (!window.confirm([peer.subject + ' @ ' + peer.hub,
          t('Revoke the {count} listed invitations on this pairing?', { count: String(shares.length) }),
          ...shares.map(row => row.alias), t('Other pairings are unaffected.')].join('\n'))) return;
        void change(async (client, signal) => {
          let confirmed = 0;
          for (const row of shares) {
            if (signal.aborted) break;
            try { await client.revoke(peer.binding, row.id, signal); confirmed++; }
            catch { /* Reconcile against the refreshed inventory; never replay an uncertain write. */ }
          }
          return t('Revocations confirmed: {confirmed}/{total}', { confirmed: String(confirmed), total: String(shares.length) });
        });
      }}>{t('Revoke listed invitations')}</Button>}
      <p>{t('Includes past and future conversation text until expiry or revocation.')}</p>
      <form className="my-2 grid gap-2" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const alias = String(data.get('alias'));
        const hours = Number(data.get('hours'));
        const existing = peer.shares.filter(row => row.alias === alias && row.accepted && row.expires > Date.now());
        if (!window.confirm([
          peer.subject + ' @ ' + peer.hub + ' · ' + peer.binding,
          t('Read-only invitation: {alias} for {hours} hours', { alias, hours: String(hours) }),
          t('Includes past and future conversation text until expiry or revocation.'),
          t('No attachments, tools or sending rights. Existing grants stay unchanged.'),
          t('Other accepted invitations for this chat on this pairing: {count}', { count: String(existing.length) }),
        ].join('\n'))) return;
        void change(async (client, signal) => {
          const id = await client.offer(peer.binding, alias, hours, signal);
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
        {share.requested && <p role="status">{t('Collaboration requested')}</p>}
        <strong>{share.alias}</strong> · {share.accepted ? t('Invitation accepted') : t('Awaiting acceptance')}
        <p>{t('Shared until {time}', { time: new Date(share.expires).toLocaleString() })}</p>
        <code className="block select-all break-all">{share.id}</code>
        {share.accepted && <Button disabled={busy} variant="secondary" onClick={() => void change(async (client, signal) => {
          const state = await client.permission(peer.binding, share.id, signal);
          if (!state.available && !state.enabled) return t('Isolated execution unavailable');
          const question = state.enabled ? t('Disable sending for this invitation?')
            : t('Allow this participant to send messages to the isolated agent?');
          if (!window.confirm(peer.subject + ' · ' + share.alias + '\n' + question)) return '';
          await state.toggle(signal);
          return state.enabled ? t('Sending disabled') : t('Sending enabled');
        })}>{t('Manage sending')}</Button>}
        <Button disabled={busy} variant="secondary" onClick={() => {
          const remaining = peer.shares.filter(row => row.id !== share.id && row.alias === share.alias
            && row.accepted && row.expires > Date.now());
          if (window.confirm([peer.subject + ' @ ' + peer.hub + ' · ' + share.alias,
            t('Other accepted invitations for this chat on this pairing: {count}', { count: String(remaining.length) }),
            t('Other pairings are unaffected.'), t('Revoke this grant?')].join('\n'))) void change(async (client, signal) => {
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

type Writer = NonNullable<Awaited<ReturnType<Client['writer']>>>;

function SharedComposer({ writer }: { writer: Writer }) {
  const { t } = useI18n();
  const [draft, edit] = useState('');
  const [notice, report] = useState('');
  const [busy, pending] = useState(false);
  const active = useRef<AbortController | null>(null);
  const request = useRef<{ text: string; id: string } | null>(null);
  const [tracking, track] = useState<string>();
  useEffect(() => () => active.current?.abort(), []);
  async function reconcile(id: string, signal: AbortSignal) {
    const state = await writer.receipt(id, signal);
    if (signal.aborted) return;
    if (request.current?.id === id) {
      const sent = request.current.text;
      request.current = null;
      edit(value => value === sent ? '' : value);
    }
    report(state === 'accepted' ? t('Received by the execution service. Waiting for a reply.')
      : state === 'blocked' ? t('Execution blocked')
      : state === 'outcome_unknown' ? t('Execution outcome unknown. Do not resend.')
      : state === 'dispatching' ? t('Sending to the execution service')
      : t('Queued for the shared agent'));
    if (state === 'accepted' || state === 'blocked') track(undefined);
  }
  async function checkReceipt() {
    if (!tracking || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    pending(true);
    try { await reconcile(tracking, controller.signal); }
    catch { if (!controller.signal.aborted) report(t('Receipt unavailable. Check again before resending.')); }
    finally {
      active.current = null;
      if (!controller.signal.aborted) pending(false);
    }
  }
  async function submit() {
    if (!draft.trim() || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    pending(true);
    report('');
    try {
      if (request.current?.text !== draft) request.current = { text: draft, id: crypto.randomUUID() };
      const id = request.current.id;
      track(id);
      await writer.submit(draft, id, controller.signal);
      if (controller.signal.aborted) return;
      request.current = null;
      edit('');
      report(t('Queued for the shared agent'));
      await reconcile(id, controller.signal).catch(() => undefined);
    } catch (error) {
      if (!controller.signal.aborted && error instanceof ApiResponseError && error.status === 429) {
        track(undefined);
        request.current = null;
        report(t('Daily collaboration limit reached'));
      } else if (!controller.signal.aborted && request.current) {
        report(t('Delivery unconfirmed. Retry unchanged to reuse the request.'));
        await reconcile(request.current.id, controller.signal).catch(() => undefined);
      }
    } finally {
      active.current = null;
      if (!controller.signal.aborted) pending(false);
    }
  }
  return <div>
    {writer.budget && <p>{t('Paid by {payer} · {left}/{limit} turns left today (UTC)', {
      payer: writer.budget.payer, left: String(writer.budget.remaining), limit: String(writer.budget.turnsPerDay),
    })}</p>}
    <textarea aria-label={t('Message shared agent')} value={draft} disabled={busy}
      onChange={event => edit(event.target.value)} />
    <Button type="button" disabled={busy || !draft.trim() || writer.budget?.remaining === 0} onClick={submit}>{t('Message shared agent')}</Button>
    {tracking && <Button type="button" disabled={busy} onClick={checkReceipt}>{t('Check delivery')}</Button>}
    <p role="status">{notice}</p>
  </div>;
}

const sharedRead = mountedReads<[Page, Writer | undefined]>();
function RequestAccess({ id }: { id: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => active.current?.abort(), []);
  async function ask() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState('sending');
    try {
      const client = await openMountedSessions(true);
      await client.requestAccess(id, controller.signal);
      if (!controller.signal.aborted) setState('sent');
    } catch { if (!controller.signal.aborted) setState('failed'); }
    finally { active.current = undefined; }
  }
  return <div>
    <Button disabled={state === 'sending' || state === 'sent'} onClick={ask}>
      {state === 'sent' ? t('Collaboration requested') : t('Request collaboration')}
    </Button>
    {state === 'failed' && <p role="alert">{t('Request unconfirmed. Ask the owner if sending is available.')}</p>}
  </div>;
}

export function Transcript({ id, desktop = false }: { id: string; desktop?: boolean }) {
  const epoch = useSyncExternalStore(subscribeRecoveryScope, recoveryEpoch);
  return <ScopedTranscript key={JSON.stringify([epoch, id])} epoch={epoch} id={id} desktop={desktop} />;
}

function ScopedTranscript({ epoch, id, desktop }: { epoch: number; id: string; desktop: boolean }) {
  const { t } = useI18n();
  const [refresh, setRefresh] = useState(0);
  const position = useRef<Page | undefined>(undefined);
  const [page, setPage] = useState<Page>();
  const [writer, setWriter] = useState<Writer>();
  const [failed, fail] = useState(false);
  const [busy, loading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let retries = 0;
    const clear = () => { position.current = undefined; setPage(undefined); setWriter(undefined); };
    async function read() {
      if (document.hidden || signal.aborted) return;
      try {
        const previous = position.current;
        const started = performance.now();
        const key = JSON.stringify([epoch, id, previous?.cursor, previous?.checkpoint]);
        const [value, access] = await sharedRead(key, signal, async shared => {
          const client = await openMountedSessions(true);
          if (recoveryEpoch() !== epoch) throw new DOMException('Account changed', 'AbortError');
          return Promise.all([client.messages(id, shared, previous, !!previous),
            client.writer(id, shared).catch(() => undefined)]);
        });
        if (signal.aborted || document.hidden || recoveryEpoch() !== epoch) return;
        setWriter(access);
        position.current = { ...value, messages: [...(previous?.messages ?? []), ...value.messages].slice(-100) };
        setPage(position.current);
        retries = 0;
        fail(false);
        const idle = previous && !value.messages.length && performance.now() - started < 1000;
        timer = window.setTimeout(read, idle ? 3000 : 0);
      } catch (error) {
        if (signal.aborted) return;
        const reset = position.current && error instanceof ApiResponseError && error.status === 409;
        clear();
        if (reset) timer = window.setTimeout(read, 0);
        else {
          fail(true);
          const transient = error instanceof ApiResponseError ? error.status >= 500
            : error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError');
          if (transient && retries < 3) timer = window.setTimeout(read, 1000 * 2 ** retries++);
        }
      } finally { if (!signal.aborted) loading(false); }
    }
    function visibility() {
      if (document.hidden) { controller.abort(); window.clearTimeout(timer); clear(); }
      else setRefresh(n => n + 1);
    }
    function invalidate() {
      controller.abort();
      window.clearTimeout(timer);
      clear();
      loading(false);
      fail(true);
    }
    function left(event: Event) {
      const detail = (event as CustomEvent).detail;
      if (detail?.epoch === epoch && detail.id === id) invalidate();
    }
    const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('aod:mount-left') : undefined;
    if (channel) channel.onmessage = event => { if (event.data === id) invalidate(); };
    window.addEventListener('aod:mount-left', left);
    document.addEventListener('visibilitychange', visibility);
    loading(true);
    void read();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('aod:mount-left', left);
      channel?.close();
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [epoch, id, refresh]);
  return <div className={desktop ? 'h-full overflow-auto p-3 text-sm' : 'max-h-96 overflow-auto border-l-2 px-3 text-sm'} aria-busy={busy}>
    {desktop && <strong>{writer ? t('Shared conversations') : t('Shared chats · read only')}</strong>}
    {page?.messages.map(row => <article key={row.sequence} className="mb-3">
      <strong>{row.role === 'user' ? t('Participant') : t('Agent reply')}</strong>
      <p className="whitespace-pre-wrap break-words">{row.text}</p>
    </article>)}
    {!writer && page && !failed && <RequestAccess key={id} id={id} />}
    {writer && <SharedComposer key={writer.key} writer={writer} />}
    {failed ? <div role="alert">{t('Shared chat unavailable. Refresh to check access.')}
      <Button disabled={busy} onClick={() => setRefresh(n => n + 1)}>{t('Check for new messages')}</Button>
    </div>
      : busy ? <p role="status">{t('Loading shared chats…')}</p>
      : page && <Button onClick={() => setRefresh(n => n + 1)}>{t('Check for new messages')}</Button>}
  </div>;
}
