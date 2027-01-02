import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowLeftRight, Copy, Link2, Plus, RefreshCcw, Server, Share2, ShieldCheck, Wifi, WifiOff, X } from 'lucide-react';
import type { FederationCreationCapabilities } from '@agentopsdeck/shared';
import { ApiResponseError, openMountedSessions, recoveryEpoch, recoveryScope, subscribeRecoveryScope } from '../api';
import { useI18n } from '../lib/i18n';
import type { InboxCreationOffer, InboxInvitation, LocalShareableSession, MountMeta, MountedSession, SharePreview } from '../lib/mounted-sessions';
import { isPermanentShare } from '../lib/mounted-sessions';
import { mountedReads } from '../lib/mounted-reads';
import { Button } from './ui/button';
import { Transcript } from './MountedTranscript';
export { Transcript };

type Client = Awaited<ReturnType<typeof openMountedSessions>>;
type Page = Awaited<ReturnType<Client['messages']>>;

function formatDurationBadge(expires: number, permanentLabel: string): string {
  if (isPermanentShare(expires)) return permanentLabel;
  const mins = Math.max(0, Math.round((expires - Date.now()) / 60000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function trPairingSummary(
  t: ReturnType<typeof useI18n>['t'],
  card: { hasRecipient: boolean; hasImport: boolean; origin: string; subject: string; hubId: string },
): string {
  if (card.hasRecipient && card.hasImport) {
    return t('Valid bidirectional pairing card ({target}). You can add as recipient and/or paired source.', {
      target: card.origin || card.subject || card.hubId,
    });
  }
  if (card.hasImport) {
    return t('Valid publisher pairing card ({target}). Click Add paired source to import from this Hub.', {
      target: card.origin || card.hubId,
    });
  }
  return t('Valid client pairing card ({target}). Click Add recipient pairing to share with this Hub.', {
    target: card.subject || card.hubId,
  });
}

export function MountedSessionsGroup({
  search = '',
  desktop = false,
  layout = 'sidebar',
}: {
  search?: string;
  desktop?: boolean;
  layout?: 'sidebar' | 'management';
}) {
  const epoch = useSyncExternalStore(subscribeRecoveryScope, recoveryEpoch);
  return <ScopedMountedSessions key={epoch} epoch={epoch} search={search} desktop={desktop} layout={layout} />;
}

function ScopedMountedSessions({
  epoch,
  search,
  desktop,
  layout,
}: {
  epoch: number;
  search: string;
  desktop: boolean;
  layout: 'sidebar' | 'management';
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState<{ after?: string }>({});
  const [hidden, setHidden] = useState(false);
  const [page, setPage] = useState<{ sessions: MountedSession[]; cursor?: string | undefined }>();
  const [selected, select] = useState<string>();
  const [busy, pending] = useState(false);
  const leaving = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => leaving.current?.abort(), []);
  async function leave(id: string) {
    if (leaving.current || !window.confirm(t('Leave this shared chat? You will need a new invitation to rejoin.'))) return;
    const controller = new AbortController();
    leaving.current = controller;
    pending(true);
    try {
      await (await openMountedSessions(true)).leave(id, controller.signal);
      if (controller.signal.aborted) return;
      window.dispatchEvent(new CustomEvent('aod:mount-left', { detail: { epoch, id } }));
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel('aod:mount-left');
        channel.postMessage(id);
        channel.close();
      }
      select(undefined);
      setQuery({});
    } catch { if (!controller.signal.aborted) fail(true); }
    finally { leaving.current = undefined; if (!controller.signal.aborted) pending(false); }
  }
  async function toggleVisibility(id: string) {
    if (leaving.current) return;
    const controller = new AbortController();
    leaving.current = controller;
    pending(true);
    try {
      await (await openMountedSessions(true)).visibility(id, !hidden, controller.signal);
      if (controller.signal.aborted) return;
      select(undefined);
      setQuery({});
      window.dispatchEvent(new CustomEvent('aod:mount-changed', { detail: { epoch } }));
    } catch { if (!controller.signal.aborted) fail(true); }
    finally { leaving.current = undefined; if (!controller.signal.aborted) pending(false); }
  }
  const [failed, fail] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let retries = 0;
    fail(false);
    setPage(undefined);
    select(undefined);
    const load = () => {
      if (controller.signal.aborted) return;
      void openMountedSessions(true).then(async client => {
        let result = await client.directory(controller.signal, query.after, search, hidden);
        for (let n = 1; n < 5 && search.trim() && !result.sessions.length && result.cursor; n++) {
          controller.signal.throwIfAborted();
          result = await client.directory(controller.signal, result.cursor, search, hidden);
        }
        return result;
      })
      .then(value => {
        if (controller.signal.aborted) return;
        retries = 0;
        fail(false);
        setPage(value);
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        const authOrMissing = error instanceof ApiResponseError && (error.status === 401 || error.status === 403 || error.status === 404);
        if (authOrMissing) {
          fail(true);
          return;
        }
        // Transient restart/network/5xx failure: retry with capped backoff instead of getting stuck.
        retries += 1;
        if (retries >= 3) fail(true);
        const delay = Math.round(Math.min(10_000, 1000 * 2 ** Math.min(retries - 1, 4)) * (0.75 + Math.random() * 0.5));
        timer = window.setTimeout(load, delay);
      });
    };
    timer = window.setTimeout(load, search ? 250 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, search, hidden]);
  const mountedList = (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-1">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setHidden(!hidden); setQuery({}); }}>
          {hidden ? t('Show visible chats') : t('Show hidden chats')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setQuery({})}>{t('Refresh shared chats')}</Button>
      </div>
      <p role="status" className="text-xs text-slate-500 dark:text-slate-400">{failed ? t('Shared chat unavailable. Refresh to check access.') :
        !page ? t('Loading shared chats…') : !page.sessions.length ? t('No shared chats available.') : null}</p>
      {page?.sessions.map(({ mountId, label, title, runtime, publisherLabel, collaborationEnabled }) => <div key={mountId} className="rounded-xl border border-slate-200/80 bg-white/75 p-2.5 shadow-2xs dark:border-slate-700/70 dark:bg-slate-900/60">
        <div className="flex items-center justify-between gap-2">
          <button type="button" aria-expanded={selected === mountId} className="min-h-9 min-w-0 flex-1 text-left"
            onClick={() => select(selected === mountId ? undefined : mountId)}>
            <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
              {title ?? label ?? t('Shared chat {id}', { id: mountId.slice(0, 8) })}
            </div>
            {(runtime || publisherLabel || collaborationEnabled) && <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
              {runtime && <span className="rounded bg-slate-100 px-1.5 py-0.5 dark:bg-slate-800">{runtime}</span>}
              {publisherLabel && <span className="truncate">{t('From {source}', { source: publisherLabel })}</span>}
              {collaborationEnabled && <span className="rounded-full bg-emerald-100 px-1.5 py-0.5 font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">{t('Collaborating')}</span>}
            </div>}
          </button>
          {desktop && <Button size="sm" variant="secondary" onClick={() => window.dispatchEvent(
            new CustomEvent('aod:open-mounted', { detail: { scope: recoveryScope(), id: mountId, label } }))}>{t('Open on my desktop')}</Button>}
        </div>
        {selected === mountId && <div className="mt-2 space-y-2">
          <Transcript id={mountId} />
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void toggleVisibility(mountId)}>
              {hidden ? t('Restore to my list') : t('Hide from my list')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void leave(mountId)}>
              {t('Leave shared chat')}
            </Button>
          </div>
        </div>}
      </div>)}
      {page?.cursor && <Button size="sm" onClick={() => setQuery({ after: page.cursor! })}>{t('Next shared page')}</Button>}
    </div>
  );

  if (layout === 'management' && !search) {
    return (
      <Sharing
        onAccepted={() => setQuery({})}
        layout="management"
        mountedCount={page?.sessions.length ?? 0}
        mountedList={mountedList}
      />
    );
  }

  return <div className="space-y-2">
    {mountedList}
    {!search && <Sharing onAccepted={() => setQuery({})} layout="sidebar" mountedCount={page?.sessions.length ?? 0} />}
  </div>;
}

function Sharing({
  onAccepted,
  layout = 'sidebar',
  mountedCount = 0,
  mountedList,
}: {
  onAccepted: () => void;
  layout?: 'sidebar' | 'management';
  mountedCount?: number;
  mountedList?: React.ReactNode;
}) {
  const { t } = useI18n();
  const [settings, setSettings] = useState<Awaited<ReturnType<Client['settings']>>>();
  const [bundleOrigin, setBundleOrigin] = useState<string>();
  const [bundleRelayOrigin, setBundleRelayOrigin] = useState<string>();
  const [inbox, setInbox] = useState<{ invitations: InboxInvitation[]; creationOffers: InboxCreationOffer[]; offlineBindings: string[] }>();
  const [creationCaps, setCreationCaps] = useState<Record<string, FederationCreationCapabilities>>({});
  const [selectedProfileByBinding, setSelectedProfileByBinding] = useState<Record<string, string>>({});
  const [localList, setLocalList] = useState<LocalShareableSession[]>();
  const [sessionFilter, setSessionFilter] = useState('');
  const [shareBinding, setShareBinding] = useState('');
  const [shareSessionKey, setShareSessionKey] = useState('');
  const [shareHours, setShareHours] = useState<0 | 1 | 24 | 168 | 720>(0);
  const [shareCollab, setShareCollab] = useState(false);
  const [preview, setPreview] = useState<SharePreview>();
  const [sharePanelOpen, setSharePanelOpen] = useState(false);

  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairJson, setPairJson] = useState('');
  const [pairBindingId, setPairBindingId] = useState('');
  const [pairLabel, setPairLabel] = useState('');
  const [pairTransport, setPairTransport] = useState<'https-signed' | 'mtls'>('mtls');
  const [pairAllowFullProxy, setPairAllowFullProxy] = useState(false);

  const [revision, reload] = useState(0);
  const [before, setBefore] = useState(0);
  const [inventory, setInventory] = useState<Awaited<ReturnType<Client['creationPage']>>>();
  const [created, setCreated] = useState<string>();
  const [manage, setManage] = useState(false);
  const [inventoryError, setInventoryError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);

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

  useEffect(() => {
    if (!sharePanelOpen) return;
    const controller = new AbortController();
    void openMountedSessions(true).then(client => client.localSessions(controller.signal))
      .then(rows => {
        if (controller.signal.aborted) return;
        setLocalList(rows);
        if (!shareSessionKey && rows[0]) setShareSessionKey(rows[0].sessionKey);
      })
      .catch(() => { if (!controller.signal.aborted) setLocalList([]); });
    return () => controller.abort();
  }, [sharePanelOpen, revision]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void openMountedSessions(true).then(async client => {
      const value = await client.settings(signal);
      const [nextInbox, bundle] = await Promise.all([
        value.publishers.length ? client.inbox(signal).catch(() => undefined) : Promise.resolve(undefined),
        layout === 'management' ? client.pairingBundle(signal).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      const onlineImports = value.imports.filter(imp => !(nextInbox?.offlineBindings.includes(imp.binding) ?? false));
      const capsEntries = await Promise.all(onlineImports.map(async imp => {
        const cap = await client.creationCapabilities(imp.binding, signal).catch((): FederationCreationCapabilities => ({ enabled: false }));
        return [imp.binding, cap] as const;
      }));
      const nextCaps: Record<string, FederationCreationCapabilities> = {};
      for (const [binding, cap] of capsEntries) nextCaps[binding] = cap;
      return { value, nextInbox, nextCaps, origin: bundle?.publisher?.origin, relayOrigin: bundle?.publisher?.relayOrigin };
    })
      .then(({ value, nextInbox, nextCaps, origin, relayOrigin }) => {
        if (signal.aborted) return;
        setSettings(value);
        setInbox(nextInbox);
        setCreationCaps(nextCaps);
        setBundleOrigin(origin);
        setBundleRelayOrigin(relayOrigin);
        setUnavailable(false);
        if (!shareBinding && value.recipients[0]) setShareBinding(value.recipients[0].binding);
      })
      .catch(() => { if (!signal.aborted) { setSettings(undefined); setUnavailable(true); } });
    return () => controller.abort();
  }, [revision, layout]);

  useEffect(() => () => active.current?.abort(), []);

  useEffect(() => {
    if (layout !== 'management' || (!pairingOpen && !sharePanelOpen)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setPairingOpen(false);
        setSharePanelOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [layout, pairingOpen, sharePanelOpen]);

  const filteredLocalSessions = useMemo(() => {
    if (!localList) return [];
    const q = sessionFilter.trim().toLowerCase();
    if (!q) return localList;
    return localList.filter(s => s.title.toLowerCase().includes(q)
      || s.runtime.toLowerCase().includes(q) || s.sessionKey.toLowerCase().includes(q));
  }, [localList, sessionFilter]);

  useEffect(() => {
    if (!sharePanelOpen || !localList) return;
    if (!filteredLocalSessions.some(s => s.sessionKey === shareSessionKey)) {
      setShareSessionKey(filteredLocalSessions[0]?.sessionKey ?? '');
      setPreview(undefined);
    }
  }, [sharePanelOpen, localList, filteredLocalSessions, shareSessionKey]);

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

  const field = 'min-h-9 w-full rounded-lg border border-slate-300/80 bg-transparent px-2 text-sm dark:border-slate-700';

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

  async function runPreview() {
    if (!shareBinding || !shareSessionKey || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setPreview(undefined);
    try {
      const client = await openMountedSessions(true);
      const result = await client.previewShare(shareBinding, [shareSessionKey], shareHours, shareCollab, controller.signal);
      if (!controller.signal.aborted) setPreview(result);
    } catch {
      if (!controller.signal.aborted) setNotice(t('Could not confirm the change. Check sharing status before trying again.'));
    } finally {
      active.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function sendDynamicShare() {
    if (!shareBinding || !shareSessionKey) return;
    void change(async (client, signal) => {
      const res = await client.offerSession(shareBinding, shareSessionKey, shareHours, { allowParticipation: shareCollab }, signal);
      if (!signal.aborted) {
        setPreview(undefined);
        if (layout === 'management') setSharePanelOpen(false);
      }
      return t('Invitation ID') + ': ' + res.id;
    });
  }

  function copyBundle(mode: 'auto' | 'mtls' | 'https-signed' = 'auto') {
    void change(async (client, signal) => {
      const raw = await client.pairingBundle(signal);
      const bundle = (() => {
        if (!raw.publisher) return raw;
        if (mode === 'https-signed') {
          if (!raw.publisher.relayOrigin) {
            const { relayOrigin: _omitRelay, ...lanPublisher } = raw.publisher;
            return {
              ...raw,
              transport: 'mtls' as const,
              publisher: lanPublisher,
              __missingRelay: true,
            };
          }
          return {
            ...raw,
            transport: 'https-signed' as const,
            publisher: { ...raw.publisher, origin: raw.publisher.relayOrigin },
          };
        }
        if (mode === 'mtls') {
          const { relayOrigin: _omitRelay, ...lanPublisher } = raw.publisher;
          return {
            ...raw,
            transport: 'mtls' as const,
            publisher: lanPublisher,
          };
        }
        return raw;
      })();
      const missingRelay = '__missingRelay' in bundle && Boolean((bundle as { __missingRelay?: boolean }).__missingRelay);
      const cleanBundle = missingRelay
        ? (() => {
            const { __missingRelay: _ignored, ...rest } = bundle as typeof bundle & { __missingRelay?: boolean };
            return rest;
          })()
        : bundle;
      const text = JSON.stringify(cleanBundle, null, 2);
      const copiedMsg = missingRelay
        ? t('HTTPS relayOrigin is not configured; copied LAN card instead.')
        : t('Pairing card copied.');
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          return copiedMsg;
        } catch {
          // Fall through to legacy execCommand copy for non-secure or restricted contexts.
        }
      }
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand('copy');
      area.remove();
      if (!copied) throw new Error('Clipboard copy failed');
      return copiedMsg;
    });
  }

  const parsedPairCard = useMemo(() => {
    const raw = pairJson.trim();
    if (!raw) return undefined;
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (!obj || typeof obj !== 'object') return { valid: false as const };
      const hubId = typeof obj.hubId === 'string' ? obj.hubId : '';
      const subject = typeof obj.subject === 'string' ? obj.subject : '';
      const clientCert = typeof obj.clientCertificatePem === 'string' ? obj.clientCertificatePem : '';
      const pub = obj.publisher && typeof obj.publisher === 'object' ? (obj.publisher as Record<string, unknown>) : undefined;
      const nodeId = typeof pub?.nodeId === 'string' ? pub.nodeId : '';
      const origin = typeof pub?.origin === 'string' ? pub.origin : '';
      const relayOrigin = typeof pub?.relayOrigin === 'string' ? pub.relayOrigin : '';
      const serverCert = typeof pub?.certificatePem === 'string' ? pub.certificatePem : '';
      const hasRecipient = !!(hubId && subject && clientCert);
      const hasImport = !!(nodeId && (relayOrigin || (origin && serverCert)));
      if (!hasRecipient && !hasImport) return { valid: false as const };
      const suggestedBinding = (nodeId || hubId || subject)
        .replace(/[^a-zA-Z0-9_.:-]/g, '-')
        .replace(/^[^a-zA-Z0-9_-]+/, '')
        .slice(0, 48);
      const displayOrigin = relayOrigin || origin;
      const suggestedLabel = displayOrigin ? `${subject || nodeId} (${displayOrigin.replace(/^https?:\/\//, '')})` : (subject || nodeId || hubId);
      return { valid: true as const, hasRecipient, hasImport, hubId, subject, nodeId, origin, relayOrigin, suggestedBinding, suggestedLabel };
    } catch {
      return { valid: false as const };
    }
  }, [pairJson]);

  function handlePairJsonChange(nextText: string) {
    setPairJson(nextText);
    try {
      const obj = JSON.parse(nextText.trim()) as Record<string, unknown>;
      if (!obj || typeof obj !== 'object') return;
      const pub = obj.publisher && typeof obj.publisher === 'object' ? (obj.publisher as Record<string, unknown>) : undefined;
      if (obj.transport === 'mtls') {
        setPairTransport('mtls');
      } else if (obj.transport === 'https-signed' && typeof pub?.relayOrigin === 'string' && pub.relayOrigin.startsWith('https://')) {
        setPairTransport('https-signed');
      } else if (typeof pub?.relayOrigin === 'string' && pub.relayOrigin.startsWith('https://')) {
        setPairTransport('https-signed');
      } else {
        setPairTransport('mtls');
      }
      if (!pairLabel.trim()) {
        const displayOrigin = (typeof pub?.relayOrigin === 'string' && pub.relayOrigin) || (typeof pub?.origin === 'string' ? pub.origin : '');
        const origin = displayOrigin.replace(/^https?:\/\//, '');
        const subj = typeof obj.subject === 'string' ? obj.subject : '';
        const rawId = (typeof pub?.nodeId === 'string' && pub.nodeId) || (typeof obj.hubId === 'string' && obj.hubId) || '';
        const suggested = origin && subj ? `${subj} · ${origin}` : (origin || subj || rawId);
        if (suggested) setPairLabel(suggested.slice(0, 64));
      }
    } catch {
      // Incomplete JSON while typing
    }
  }

  function submitPairing(mode: 'recipient' | 'import' | 'both') {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(pairJson) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object') throw new Error();
    } catch {
      setNotice(t('Invalid pairing card JSON.'));
      return;
    }
    const bindingId = pairBindingId.trim();
    if (!bindingId) { setNotice(t('Invalid pairing card JSON.')); return; }
    const hubId = typeof parsed.hubId === 'string' ? parsed.hubId : '';
    const subject = typeof parsed.subject === 'string' ? parsed.subject : '';
    const clientCertificatePem = typeof parsed.clientCertificatePem === 'string' ? parsed.clientCertificatePem : '';
    const pub = parsed.publisher as Record<string, unknown> | undefined;
    const nodeId = typeof pub?.nodeId === 'string' ? pub.nodeId : '';
    const directOrigin = typeof pub?.origin === 'string' ? pub.origin : '';
    const relayOrigin = typeof pub?.relayOrigin === 'string' ? pub.relayOrigin : '';
    const serverCertificatePem = typeof pub?.certificatePem === 'string' ? pub.certificatePem : '';
    const useRelay = pairTransport === 'https-signed' && !!relayOrigin;
    const chosenOrigin = useRelay ? relayOrigin : directOrigin;
    const chosenTransport = useRelay ? 'https-signed' : 'mtls';

    if (mode === 'recipient' || mode === 'both') {
      if (!hubId || !subject || !clientCertificatePem) { setNotice(t('Invalid pairing card JSON.')); return; }
    }
    if (mode === 'import' || mode === 'both') {
      if (!nodeId || !chosenOrigin || (chosenTransport === 'mtls' && !serverCertificatePem)) { setNotice(t('Invalid pairing card JSON.')); return; }
    }

    if (mode === 'both') {
      void change(async (client, signal) => {
        await client.addRecipientPairing({
          bindingId,
          hubId,
          subject,
          certificatePem: clientCertificatePem,
          label: pairLabel,
          allowFullProxy: pairAllowFullProxy,
        }, signal);
        await client.addImportPairing({
          bindingId,
          nodeId,
          origin: chosenOrigin,
          transport: chosenTransport,
          ...(serverCertificatePem ? { certificatePem: serverCertificatePem } : {}),
          label: pairLabel,
        }, signal);
        if (!signal.aborted) {
          setPairJson('');
          setPairBindingId('');
          setPairLabel('');
          setPairTransport('mtls');
          setPairAllowFullProxy(false);
          if (layout === 'management') setPairingOpen(false);
        }
        return t('Bidirectional pairing added.');
      });
      return;
    }

    if (mode === 'recipient') {
      void change(async (client, signal) => {
        await client.addRecipientPairing({
          bindingId,
          hubId,
          subject,
          certificatePem: clientCertificatePem,
          label: pairLabel,
          allowFullProxy: pairAllowFullProxy,
        }, signal);
        if (!signal.aborted) {
          setPairJson('');
          setPairBindingId('');
          setPairLabel('');
          setPairAllowFullProxy(false);
          if (layout === 'management') setPairingOpen(false);
        }
        return t('Recipient pairing added.');
      });
    } else {
      void change(async (client, signal) => {
        await client.addImportPairing({
          bindingId,
          nodeId,
          origin: chosenOrigin,
          transport: chosenTransport,
          ...(serverCertificatePem ? { certificatePem: serverCertificatePem } : {}),
          label: pairLabel,
        }, signal);
        if (!signal.aborted) {
          setPairJson('');
          setPairBindingId('');
          setPairLabel('');
          setPairTransport('mtls');
          if (layout === 'management') setPairingOpen(false);
        }
        return t('Paired source added.');
      });
    }
  }

  const pendingCount = (inbox?.invitations.length ?? 0) + (inbox?.creationOffers.length ?? 0);

  const hubTopologyPeers = useMemo(() => {
    if (!settings) return [];
    type PeerNode = {
      binding: string;
      label?: string;
      hubId?: string;
      origin?: string;
      canShareOut: boolean;
      canImport: boolean;
      shareCount: number;
      offline: boolean;
    };
    const map = new Map<string, PeerNode>();
    for (const r of settings.recipients) {
      map.set(r.binding, {
        binding: r.binding,
        ...(r.label ? { label: r.label } : {}),
        hubId: r.hub,
        canShareOut: true,
        canImport: false,
        shareCount: r.shares.length,
        offline: false,
      });
    }
    for (const imp of settings.imports) {
      const existing = map.get(imp.binding);
      const offline = inbox?.offlineBindings.includes(imp.binding) ?? false;
      if (existing) {
        existing.canImport = true;
        existing.offline = offline;
        if (imp.origin) existing.origin = imp.origin;
        if (!existing.label && imp.label) existing.label = imp.label;
      } else {
        map.set(imp.binding, {
          binding: imp.binding,
          ...(imp.label ? { label: imp.label } : {}),
          ...(imp.origin ? { origin: imp.origin } : {}),
          canShareOut: false,
          canImport: true,
          shareCount: 0,
          offline,
        });
      }
    }
    return [...map.values()];
  }, [settings, inbox]);

  const totalSharesOut = settings?.recipients.reduce((acc, r) => acc + r.shares.length, 0) ?? 0;
  const onlinePeersCount = hubTopologyPeers.filter(p => !p.offline).length;

  const renderDirectCreationControls = (binding: string) => {
    const caps = creationCaps[binding];
    if (!caps?.enabled || !caps.profiles || caps.profiles.length === 0) return null;
    const activeProfile = selectedProfileByBinding[binding] && caps.profiles.some(p => p.id === selectedProfileByBinding[binding])
      ? selectedProfileByBinding[binding]!
      : caps.profiles[0]!.id;
    const exhausted = caps.remainingToday !== undefined && caps.remainingToday <= 0;
    return (
      <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-slate-200/70 pt-2 dark:border-slate-700/70">
        <select
          name={`directCreateProfile-${binding}`}
          aria-label={t('Isolated profile')}
          className="h-7 min-w-0 flex-1 rounded-md border border-slate-300/80 bg-transparent px-1.5 text-[11px] dark:border-slate-700"
          value={activeProfile}
          disabled={busy}
          onChange={e => setSelectedProfileByBinding(prev => ({ ...prev, [binding]: e.target.value }))}
        >
          {caps.profiles.map(p => (
            <option key={p.id} value={p.id}>
              {p.runtime ? `${p.runtime} · ${p.id}` : p.id}
            </option>
          ))}
        </select>
        {caps.remainingToday !== undefined && caps.maxSessionsPerDay !== undefined && (
          <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            {caps.remainingToday}/{caps.maxSessionsPerDay}
          </span>
        )}
        <Button
          size="sm"
          variant="secondary"
          type="button"
          className="h-7 px-2 text-[11px]"
          disabled={busy || exhausted}
          onClick={() => {
            void change(async (client, signal) => {
              const mount = await client.createDirectSession(binding, activeProfile, signal);
              if (!mount) return t('Creation unconfirmed. Check with the owner before requesting another invitation.');
              if (!signal.aborted) {
                setCreated(mount);
                onAccepted();
                window.dispatchEvent(new CustomEvent('aod:mount-changed', { detail: { epoch: recoveryEpoch() } }));
              }
              return t('New conversation added to your Hub.');
            });
          }}
        >
          <Plus size={11} /> {t('Create session')}
        </Button>
      </div>
    );
  };

  const inboxSection = settings?.publishers.length ? <section className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-slate-700/70 dark:bg-slate-900/40">
      <div className="mb-1.5 flex items-center justify-between">
        <strong className="text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
          {t('Incoming invitations')}{pendingCount > 0 ? ` (${pendingCount})` : ''}
        </strong>
      </div>
      {pendingCount === 0 && <p className="text-xs text-slate-500">{t('No pending invitations.')}</p>}
      {inbox && inbox.offlineBindings.length > 0 && <p role="status" className="mt-1 rounded bg-amber-50 px-2 py-1 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
        {t('Offline paired sources: {sources}', { sources: inbox.offlineBindings.join(', ') })}
      </p>}
      <div className="space-y-1.5">
        {inbox?.invitations.map(inv => <div key={inv.id} className="flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900">
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{inv.title ?? inv.alias}</div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
              <span>{t('From {source}', { source: inv.publisherLabel ?? inv.binding })}</span>
              {inv.runtime && <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] dark:bg-slate-800">{inv.runtime}</span>}
              <span>· {formatDurationBadge(inv.expires, t('Permanent'))}</span>
            </div>
          </div>
          <Button size="sm" disabled={busy} onClick={() => void change(async (client, signal) => {
            await client.accept(inv.binding, inv.id, signal);
            if (!signal.aborted) {
              onAccepted();
              window.dispatchEvent(new CustomEvent('aod:mount-changed', { detail: { epoch: recoveryEpoch() } }));
            }
            return t('Shared chat added.');
          })}>{t('Accept')}</Button>
        </div>)}
        {inbox?.creationOffers.map(offer => <div key={offer.id} className="flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900">
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{offer.profile}</div>
            <div className="text-xs text-slate-500">
              {t('From {source}', { source: offer.publisherLabel ?? offer.binding })} · {formatDurationBadge(offer.expires, t('Permanent'))}
            </div>
          </div>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void change(async (client, signal) => {
            const mount = await client.redeemCreation(offer.binding, offer.id, signal);
            if (!mount) return t('Creation unconfirmed. Check with the owner before requesting another invitation.');
            if (!signal.aborted) { setCreated(mount); onAccepted(); }
            return t('New conversation added to your Hub.');
          })}>{t('Create session')}</Button>
        </div>)}
      </div>
    </section> : null;

  const managementTopologyLayout = layout === 'management' && settings ? (
    <div className="space-y-4">
      <div className="grid gap-3 xl:grid-cols-[minmax(17rem,22rem)_minmax(0,1fr)]">
        {/* Local Hub identity card */}
        <section className="rounded-2xl border border-blue-200/80 bg-gradient-to-br from-blue-50/85 via-white/90 to-indigo-50/60 p-4 shadow-xs dark:border-blue-500/30 dark:from-blue-950/40 dark:via-slate-900/90 dark:to-indigo-950/30">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="grid h-8 w-8 place-items-center rounded-xl bg-blue-600 text-white shadow-xs">
                <Server size={16} />
              </span>
              <div>
                <p className="text-[0.62rem] font-black uppercase tracking-[0.14em] text-blue-600 dark:text-blue-400">
                  {t('This Hub (Local)')}
                </p>
                <p className="text-sm font-black text-slate-900 dark:text-slate-100">{settings.subject}</p>
              </div>
            </div>
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[0.65rem] font-bold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
              <ShieldCheck size={11} />
              {bundleOrigin && bundleRelayOrigin ? t('Dual-mode') : bundleRelayOrigin ? t('HTTPS') : t('mTLS')}
            </span>
          </div>
          <dl className="mt-3 space-y-1 text-[11px] text-slate-600 dark:text-slate-300">
            <div className="flex items-center justify-between gap-2">
              <dt className="shrink-0 text-slate-400">{t('Hub ID')}</dt>
              <dd className="truncate font-mono select-all">{settings.hub}</dd>
            </div>
            {settings.node && (
              <div className="flex items-center justify-between gap-2">
                <dt className="shrink-0 text-slate-400">{t('Connector node ID')}</dt>
                <dd className="truncate font-mono select-all">{settings.node}</dd>
              </div>
            )}
            {bundleOrigin && (
              <div className="flex items-center justify-between gap-2">
                <dt className="shrink-0 text-slate-400">{t('mTLS Endpoint')}</dt>
                <dd className="truncate font-mono text-blue-700 dark:text-blue-300 select-all">{bundleOrigin}</dd>
              </div>
            )}
            {bundleRelayOrigin && (
              <div className="flex items-center justify-between gap-2">
                <dt className="shrink-0 text-slate-400">{t('HTTPS Relay')}</dt>
                <dd className="truncate font-mono text-indigo-700 dark:text-indigo-300 select-all">{bundleRelayOrigin}</dd>
              </div>
            )}
          </dl>
          <div className="mt-3 grid grid-cols-2 gap-2 text-center">
            <div className="rounded-xl border border-slate-200/80 bg-white/80 px-2 py-1.5 dark:border-slate-700/70 dark:bg-slate-900/70">
              <div className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{t('Paired Hubs')}</div>
              <div className="text-sm font-black text-slate-900 dark:text-slate-100">{onlinePeersCount}/{hubTopologyPeers.length}</div>
            </div>
            <div className="rounded-xl border border-slate-200/80 bg-white/80 px-2 py-1.5 dark:border-slate-700/70 dark:bg-slate-900/70">
              <div className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{t('Mounted / Out')}</div>
              <div className="text-sm font-black text-slate-900 dark:text-slate-100">{mountedCount} / {totalSharesOut}</div>
            </div>
          </div>
          <div className="mt-3 flex items-center gap-1.5">
            <div className="grid min-w-0 flex-1 grid-cols-2 gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                type="button"
                disabled={busy}
                onClick={() => copyBundle('mtls')}
                className="h-8 min-w-0 whitespace-nowrap px-2.5 text-xs"
                title={t('Copy LAN card')}
              >
                <Copy size={12} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{t('Copy LAN card')}</span>
              </Button>
              <Button
                size="sm"
                variant="secondary"
                type="button"
                disabled={busy || !bundleRelayOrigin}
                onClick={() => copyBundle('https-signed')}
                className="h-8 min-w-0 whitespace-nowrap px-2.5 text-xs"
                title={bundleRelayOrigin ? t('Copy HTTPS card') : t('HTTPS relayOrigin is not configured; copied LAN card instead.')}
              >
                <Copy size={12} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{t('Copy HTTPS card')}</span>
              </Button>
            </div>
            <Button size="sm" variant="ghost" type="button" className="h-8 w-8 shrink-0 p-0" disabled={busy} onClick={() => { setNotice(''); reload(n => n + 1); }} aria-label={t('Refresh sharing status')}>
              <RefreshCcw size={13} />
            </Button>
          </div>
        </section>

        {/* Paired Hub Mesh Topology Cards */}
        <section className="rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4 dark:border-slate-700/70 dark:bg-slate-900/50">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Link2 size={15} className="text-blue-600 dark:text-blue-400" />
              <h4 className="text-xs font-black uppercase tracking-[0.14em] text-slate-700 dark:text-slate-200">
                {t('Federated Hub Mesh')}
              </h4>
              <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                {hubTopologyPeers.length > 0
                  ? t('{online} of {total} paired Hubs reachable over mTLS', { online: onlinePeersCount, total: hubTopologyPeers.length })
                  : t('No partner Hubs paired yet')}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {settings.node && settings.recipients.length > 0 && (
                <Button size="sm" variant="secondary" type="button" className="h-7 rounded-lg px-2.5 text-xs" onClick={() => setSharePanelOpen(true)}>
                  <Share2 size={12} /> {t('Share session')}
                </Button>
              )}
              {(settings.canAddRecipient || settings.canAddImport) && (
                <Button size="sm" type="button" className="h-7 rounded-lg px-2.5 text-xs" onClick={() => setPairingOpen(true)}>
                  <Plus size={12} /> {t('Pair Hub')}
                </Button>
              )}
            </div>
          </div>

          {hubTopologyPeers.length === 0 ? (
            <div className="mt-3 rounded-xl border border-dashed border-slate-300/80 bg-white/70 p-4 text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-900/60 dark:text-slate-400">
              {t('Click + Pair Hub above to exchange mTLS or HTTPS pairing cards with another Hub without restarting.')}
            </div>
          ) : (
            <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
              {hubTopologyPeers.map(peer => (
                <article
                  key={peer.binding}
                  className="rounded-xl border border-slate-200/80 bg-white/90 p-3 shadow-2xs transition hover:border-blue-300 dark:border-slate-700/70 dark:bg-slate-900/80"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        {peer.offline
                          ? <WifiOff size={13} className="shrink-0 text-amber-500" />
                          : <Wifi size={13} className="shrink-0 text-emerald-500" />}
                        <span className="truncate text-sm font-bold text-slate-900 dark:text-slate-100">
                          {peer.label ?? peer.binding}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {peer.binding}
                      </p>
                    </div>
                    <span className={peer.offline
                      ? 'shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                      : 'shrink-0 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'}>
                      {peer.offline ? t('Offline') : t('Online')}
                    </span>
                  </div>
                  {peer.origin && (
                    <p className="mt-1.5 truncate font-mono text-[11px] text-blue-700 dark:text-blue-300">{peer.origin}</p>
                  )}
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 border-t border-slate-100 pt-2 text-[11px] dark:border-slate-800">
                    <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 px-1.5 py-0.5 font-semibold text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">
                      <ArrowLeftRight size={11} />
                      {peer.canShareOut && peer.canImport
                        ? t('Bidirectional')
                        : peer.canShareOut
                          ? t('Outbound share')
                          : t('Inbound import')}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <span className="text-slate-500 dark:text-slate-400">
                        {t('{count} active shares', { count: peer.shareCount })}
                      </span>
                      {peer.canShareOut && (
                        <Button
                          size="sm"
                          variant="secondary"
                          type="button"
                          className="h-6 px-2 text-[11px]"
                          onClick={() => { setShareBinding(peer.binding); setSharePanelOpen(true); }}
                        >
                          <Share2 size={11} /> {t('Share')}
                        </Button>
                      )}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  ) : null;

  const controlsSection = (
    <div className="space-y-2.5 break-words text-sm">
    {/* RFC §2 Dynamic Local Session Sharing Panel */}
    {settings?.node && settings.recipients.length > 0 && <details open={sharePanelOpen}
      onToggle={event => setSharePanelOpen(event.currentTarget.open)}
      className="rounded-lg border border-slate-200/80 p-2.5 dark:border-slate-700/70">
      <summary className="cursor-pointer font-medium">{t('Share a local chat')}</summary>
      <div className="mt-2 grid gap-2">
        <label className="grid gap-1 text-xs">{t('Paired source')}
          <select className={field} name="shareBinding" value={shareBinding} onChange={e => { setShareBinding(e.target.value); setPreview(undefined); }}>
            {settings.recipients.map(peer => <option key={peer.binding} value={peer.binding}>
              {peer.label ? `${peer.label} (${peer.binding})` : `${peer.subject} · ${peer.binding}`}
            </option>)}
          </select>
        </label>
        <label className="grid gap-1 text-xs">{t('Filter local chats')}
          <input className={field} name="sessionFilter" value={sessionFilter} onChange={e => setSessionFilter(e.target.value)}
            placeholder={t('Filter local chats')} />
        </label>
        <label className="grid gap-1 text-xs">{t('Select a local chat')}
          <select className={field} name="shareSessionKey" value={shareSessionKey} onChange={e => { setShareSessionKey(e.target.value); setPreview(undefined); }}>
            {filteredLocalSessions.length === 0 && <option value="">{t('No local chats available to share.')}</option>}
            {filteredLocalSessions.map(s => <option key={s.sessionKey} value={s.sessionKey}>
              [{s.runtime}] {s.title}
            </option>)}
          </select>
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="grid gap-1 text-xs">{t('Sharing duration')}
            <select className={field} name="shareHours" value={shareHours} onChange={e => { setShareHours(Number(e.target.value) as 0 | 1 | 24 | 168 | 720); setPreview(undefined); }}>
              <option value={0}>{t('Permanent (until revoked)')}</option>
              <option value={720}>{t('30 days')}</option>
              <option value={168}>{t('One week')}</option>
              <option value={24}>{t('24 hours')}</option>
              <option value={1}>{t('1 hour')}</option>
            </select>
          </label>
          <label className="grid gap-1 text-xs">{t('Permission level')}
            <select className={field} name="sharePermission" value={shareCollab ? 'collab' : 'ro'} onChange={e => { setShareCollab(e.target.value === 'collab'); setPreview(undefined); }}>
              <option value="ro">{t('Read only (view conversation)')}</option>
              <option value="collab">{t('Collaborate (view + send messages)')}</option>
            </select>
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" type="button" disabled={busy || !shareBinding || !shareSessionKey} onClick={() => void runPreview()}>
            {t('Preview what recipient sees')}
          </Button>
          <Button size="sm" type="button" disabled={busy || !shareBinding || !shareSessionKey} onClick={sendDynamicShare}>
            {t('Send invitation')}
          </Button>
        </div>
        {preview && <div className="rounded-md border border-blue-200/80 bg-blue-50/50 p-2 text-xs dark:border-blue-800/60 dark:bg-blue-950/30">
          <div className="font-semibold">{t('Recipient will see:')} {preview.subject} @ {preview.hub}</div>
          {preview.items.map(item => item.shareable ? <div key={item.sessionKey} className="mt-1">
            <div><strong>[{item.runtime}] {item.title}</strong> · {item.scope === 'collaborate' ? t('Collaborating') : t('View only')}</div>
            <div className="text-slate-500">
              {item.existingAccepted ? t('Already accepted') : item.existingPending ? t('Pending invitation') : null}
            </div>
          </div> : <div key={item.sessionKey} className="mt-1 text-red-600">{item.reason}</div>)}
          <div className="mt-1 text-slate-500">{t('Excludes attachments, tools, and approvals.')}</div>
        </div>}
      </div>
    </details>}

    {/* Dynamic Pairing Management (Hot Reload, No Restart) */}
    {settings && <details open={pairingOpen} onToggle={e => setPairingOpen(e.currentTarget.open)}
      className="rounded-lg border border-slate-200/80 p-2.5 dark:border-slate-700/70">
      <summary className="cursor-pointer font-medium">{t('Manage pairings')}</summary>
      <div className="mt-2 space-y-2 text-xs">
        <div className="break-all space-y-0.5 text-slate-600 dark:text-slate-300">
          <p>{t('Hub ID')}: <code className="select-all">{settings.hub}</code></p>
          <p>{t('Member ID')}: <code className="select-all">{settings.subject}</code></p>
          {settings.node && <p>{t('Connector node ID')}: <code className="select-all">{settings.node}</code></p>}
        </div>
        <p className="rounded-md bg-slate-100/80 px-2 py-1.5 text-[11px] leading-relaxed text-slate-600 dark:bg-slate-800/70 dark:text-slate-300">
          {t('Hot pairing takes effect immediately without restart: 1) Copy your pairing card and send it to the partner Hub; 2) Enter the exact same Pairing ID on both Hubs, paste the partner card below, and click Add recipient pairing and/or Add paired source.')}
        </p>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" variant="secondary" type="button" className="h-8 whitespace-nowrap px-2.5 text-xs" disabled={busy} onClick={() => copyBundle('mtls')}>
            <Copy size={12} className="shrink-0" aria-hidden="true" />
            <span>{t('Copy LAN card')}</span>
          </Button>
          <Button size="sm" variant="secondary" type="button" className="h-8 whitespace-nowrap px-2.5 text-xs" disabled={busy || !bundleRelayOrigin} onClick={() => copyBundle('https-signed')}>
            <Copy size={12} className="shrink-0" aria-hidden="true" />
            <span>{t('Copy HTTPS card')}</span>
          </Button>
        </div>
        {settings.imports.length > 0 && <div className="space-y-1.5 border-t pt-2">
          <div className="font-semibold text-slate-700 dark:text-slate-200">{t('Paired sources')}</div>
          {settings.imports.map(src => {
            const offline = inbox?.offlineBindings.includes(src.binding) ?? false;
            return <div key={src.binding} className="rounded-md border border-slate-200/80 bg-white/70 px-2 py-1.5 dark:border-slate-700/70 dark:bg-slate-900/50">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 font-medium">
                    <span className="truncate">{src.label ? `${src.label} (${src.binding})` : src.binding}</span>
                    <span className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[9px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                      {src.transport === 'https-signed' ? t('HTTPS') : t('mTLS')}
                    </span>
                    <span className={offline
                      ? 'rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                      : 'rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'}>
                      {offline ? t('Offline') : t('Online')}
                    </span>
                  </div>
                  {src.origin && <div className="truncate text-[11px] text-slate-500">{src.origin}</div>}
                </div>
                {src.dynamic && <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
                  if (!window.confirm(t('Remove this paired source? You will no longer receive invitations or updates from it.'))) return;
                  void change(async (client, signal) => {
                    await client.removeImportPairing(src.binding, signal);
                    if (!signal.aborted) onAccepted();
                    return t('Paired source removed.');
                  });
                }}>{t('Remove paired source')}</Button>}
              </div>
              {!offline && renderDirectCreationControls(src.binding)}
            </div>;
          })}
        </div>}
        {(settings.canAddRecipient || settings.canAddImport) && <div className="grid gap-1.5 border-t pt-2">
          <label className="grid gap-1">{t('Pairing ID (binding)')}
            <input className={field} name="pairBindingId" value={pairBindingId} onChange={e => setPairBindingId(e.target.value)} placeholder={t('e.g. alice-mac')} />
          </label>
          <label className="grid gap-1">{t('Display label (optional)')}
            <input className={field} name="pairLabel" value={pairLabel} onChange={e => setPairLabel(e.target.value)} placeholder={t('e.g. Alice · Mac')} />
          </label>
          <label className="grid gap-1">{t('Paste partner pairing card JSON')}
            <textarea className="min-h-16 w-full rounded-lg border border-slate-300/80 bg-transparent p-2 font-mono text-xs dark:border-slate-700"
              name="pairJson" value={pairJson} onChange={e => handlePairJsonChange(e.target.value)} />
          </label>
          {parsedPairCard && (
            <div className={parsedPairCard.valid
              ? 'rounded-md border border-emerald-200 bg-emerald-50/70 px-2 py-1.5 text-[11px] text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-950/40 dark:text-emerald-300'
              : 'rounded-md border border-amber-200 bg-amber-50/70 px-2 py-1.5 text-[11px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-950/40 dark:text-amber-300'}>
              {parsedPairCard.valid
                ? trPairingSummary(t, parsedPairCard)
                : t('Invalid pairing card JSON.')}
            </div>
          )}
          {parsedPairCard?.valid && parsedPairCard.hasImport && parsedPairCard.relayOrigin && (
            <label className="grid gap-1">
              <span>{t('Connection')}</span>
              <select
                className={field}
                name="pairTransport"
                value={pairTransport}
                onChange={e => setPairTransport(e.target.value === 'https-signed' ? 'https-signed' : 'mtls')}
              >
                <option value="https-signed">{t('HTTPS Tunnel')} · {parsedPairCard.relayOrigin}</option>
                {parsedPairCard.origin && <option value="mtls">{t('Direct mTLS')} · {parsedPairCard.origin}</option>}
              </select>
            </label>
          )}
          {settings.canAddRecipient && (
            <label className="flex items-start gap-2 rounded-md border border-slate-200/80 px-2 py-1.5 text-[11px] dark:border-slate-700/70">
              <input
                type="checkbox"
                name="pairAllowFullProxy"
                className="mt-0.5"
                checked={pairAllowFullProxy}
                onChange={e => setPairAllowFullProxy(e.target.checked)}
              />
              <span>
                <span className="font-medium text-slate-700 dark:text-slate-200">{t('Allow full Hub proxy (owned Hubs only)')}</span>
                <span className="block text-[10px] text-slate-500">{t('Default: shared resources only. Enable only for Hubs you own.')}</span>
              </span>
            </label>
          )}
          <div className="flex flex-wrap gap-1.5">
            {settings.canAddRecipient && <Button size="sm" type="button" disabled={busy || !pairBindingId.trim() || !pairJson.trim() || (parsedPairCard?.valid === true && !parsedPairCard.hasRecipient)}
              onClick={() => submitPairing('recipient')}>{t('Add recipient pairing')}</Button>}
            {settings.canAddImport && <Button size="sm" variant="secondary" type="button" disabled={busy || !pairBindingId.trim() || !pairJson.trim() || (parsedPairCard?.valid === true && !parsedPairCard.hasImport)}
              onClick={() => submitPairing('import')}>{t('Add paired source')}</Button>}
          </div>
        </div>}
      </div>
    </details>}

    {/* Fallback Manual Accept by Invitation ID */}
    {settings?.publishers.length ? <details className="rounded-lg border border-slate-200/80 p-2 dark:border-slate-700/70">
      <summary className="cursor-pointer text-xs text-slate-600 dark:text-slate-300">{t('Accept by invitation ID')}</summary>
      <form className="mt-2 grid gap-2" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void change(async (client, signal) => {
          await client.accept(String(data.get('publisher')), String(data.get('invite')).trim(), signal);
          if (!signal.aborted) {
            onAccepted();
            window.dispatchEvent(new CustomEvent('aod:mount-changed', { detail: { epoch: recoveryEpoch() } }));
          }
          return t('Shared chat added.');
        });
      }}>
        <label className="text-xs">{t('Paired source')}<select className={field} name="publisher">
          {settings.publishers.map(name => <option key={name}>{name}</option>)}
        </select></label>
        <label className="text-xs">{t('Invitation ID')}<input name="invite" className={field} autoComplete="off" required maxLength={36} /></label>
        <Button size="sm" disabled={busy}>{t('Accept invitation')}</Button>
      </form>
      <form className="mt-3 grid gap-2 border-t pt-2" onSubmit={redeem}>
        <label className="text-xs">{t('Paired source')}<select name="source" className={field}>
          {settings.publishers.map(name => <option key={name}>{name}</option>)}
        </select></label>
        <label className="text-xs">{t('Creation invitation ID')}<input name="code" autoComplete="off" className={field} required maxLength={36} /></label>
        <Button size="sm" variant="secondary" disabled={busy}>{t('Create or recover conversation')}</Button>
      </form>
      {created && <div className="mt-2"><Transcript key={created} id={created} /></div>}
    </details> : null}

    {/* Creation Invitations Admin */}
    {settings?.node && <details onToggle={event => setManage(event.currentTarget.open)}
      className="rounded-lg border border-slate-200/80 p-2 dark:border-slate-700/70">
      <summary className="cursor-pointer font-medium">{t('Creation invitations')}</summary>
      {inventoryError && <p role="alert">{t('Sharing settings unavailable.')}</p>}
      {manage && !inventory && !inventoryError && <p role="status">{t('Loading shared chats…')}</p>}
      {inventory && (inventory.profiles.length ? <form className="mt-2 grid gap-2" onSubmit={issue}>
        <label className="text-xs">{t('Isolated profile')}<select name="profile" className={field}>
          {inventory.profiles.map(name => <option key={name}>{name}</option>)}
        </select></label>
        <fieldset><legend className="text-xs">{t('Choose 1 to 32 contacts.')}</legend>
          <label className="text-xs">{t('Replace selection by Hub')}
            <select className={field} name="hubGroupSelector" value="" onChange={event => {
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
          {settings.recipients.map(peer => <label key={JSON.stringify([peer.hub, peer.subject, peer.binding])} className="block break-all text-xs">
            <input type="checkbox" name="contacts" data-group={peer.group} data-hub={peer.hub} value={peer.binding} /> {peer.label ?? peer.subject} · {peer.binding}
          </label>)}
        </fieldset>
        <label className="text-xs">{t('Sharing duration')}<select name="duration" className={field}>
          <option value="1">{t('1 hour')}</option><option value="24">{t('24 hours')}</option>
        </select></label>
        <p className="text-xs text-slate-500">{t('Each invitation creates one new conversation. Reading ends at expiry. Sending requires separate permission.')}</p>
        <Button size="sm" disabled={busy || !settings.recipients.length}>{t('Issue invitations')}</Button>
      </form> : <p className="mt-1 text-xs text-slate-500">{t('Isolated execution unavailable')}</p>)}
      {inventory?.offers.map(row => <article key={row.id} className="mt-2 border-t pt-2 break-all text-xs">
        <strong>{row.subject} · {row.binding} · {row.profile}</strong>
        <p>{row.status === 'active' ? t('Active invitation') : row.status === 'expired' ? t('Invitation expired')
          : row.status === 'revoked' ? t('Revoked grant') : t('Isolated execution unavailable')} · {' '}
          {row.outcome === 'created' ? t('Conversation created') : row.outcome === 'unknown' ? t('Creation unconfirmed') : t('Unused invitation')}</p>
        <p>{isPermanentShare(row.expires) ? t('Permanent (until revoked)') : t('Shared until {time}', { time: new Date(row.expires).toLocaleString() })}</p>
        <code className="block select-all">{row.id}</code>
        {(row.status === 'active' || row.status === 'unavailable') && <Button size="sm" variant="secondary"
          value={row.id} onClick={retire} disabled={busy}>{t('Revoke')}</Button>}
      </article>)}
      {inventory?.next && <Button size="sm" disabled={busy} onClick={() => setBefore(inventory.next!)}>{t('Older invitations')}</Button>}
      {before > 0 && <Button size="sm" disabled={busy} onClick={() => setBefore(0)}>{t('Latest invitations')}</Button>}
    </details>}

    {/* Per-recipient active shares & controls */}
    {settings?.recipients.map(peer => <details key={peer.binding} className="rounded-lg border border-slate-200/80 p-2 dark:border-slate-700/70">
      <summary className="cursor-pointer font-medium">
        {peer.label ? `${peer.label} (${peer.binding})` : peer.binding} · {peer.shares.length}
        <span className={peer.allowFullProxy
          ? 'ml-1.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
          : 'ml-1.5 rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300'}>
          {peer.allowFullProxy ? t('Full proxy') : t('Shared only')}
        </span>
      </summary>
      <p className="mt-1 break-all text-xs text-slate-500">{peer.subject} · {peer.hub}</p>
      {peer.dynamic && (
        <label className="mt-1.5 flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
          <input
            type="checkbox"
            name={`allowFullProxy-${peer.binding}`}
            checked={peer.allowFullProxy}
            disabled={busy}
            onChange={e => {
              const next = e.target.checked;
              if (next && !window.confirm(t('Enable full Hub proxy for this recipient? Only enable for Hubs you own.'))) return;
              void change(async (client, signal) => {
                await client.setRecipientFullProxy(peer.binding, next, signal);
                return next ? t('Full Hub proxy enabled.') : t('Full Hub proxy disabled.');
              });
            }}
          />
          <span>{t('Allow full Hub proxy (owned Hubs only)')}</span>
        </label>
      )}
      {peer.dynamic && (
        <label className="mt-1.5 flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
          <input
            type="checkbox"
            name={`allowDirectCreation-${peer.binding}`}
            checked={Boolean(peer.creationPolicy?.enabled)}
            disabled={busy}
            onChange={e => {
              const next = e.target.checked;
              void change(async (client, signal) => {
                await client.setRecipientCreationPolicy(peer.binding, next ? {
                  enabled: true,
                  allowedRuntimes: ['codex', 'antigravity'],
                  maxSessionsPerDay: 5,
                  maxActiveSessions: 3,
                  autoParticipate: true,
                  defaultShareHours: 0,
                } : null, signal);
                return next ? t('Direct session creation enabled.') : t('Direct session creation disabled.');
              });
            }}
          />
          <span>{t('Allow direct session creation (quota limited)')}</span>
        </label>
      )}
      {peer.dynamic && <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
        if (!window.confirm(t('Permanently disconnect these pairings? Chat access, layouts and creation will stop. Reconnecting requires new pairing IDs.'))) return;
        void change(async (client, signal) => {
          await client.removeRecipientPairing(peer.binding, signal);
          return t('Pairing removed.');
        });
      }}>{t('Remove pairing')}</Button>}
      <form className="mt-2 flex items-end gap-1.5" key={JSON.stringify([settings.subject, peer.hub, peer.subject, peer.group])} onSubmit={event => {
        event.preventDefault();
        const group = String(new FormData(event.currentTarget).get('group')).trim();
        void change(async (client, signal) => {
          await client.saveContact(peer, group, signal);
          return t('Contact list updated.');
        });
      }}>
        <label className="flex-1 text-xs">{t('Contact group')}<input className={field} name="group" maxLength={64} defaultValue={peer.group} /></label>
        <Button size="sm" disabled={busy}>{t('Save contact')}</Button>
      </form>
      {peer.shares.length > 1 && <Button size="sm" className="mt-2" disabled={busy} variant="secondary" onClick={() => {
        const shares = peer.shares;
        if (!window.confirm([peer.subject + ' @ ' + peer.hub,
          t('Revoke the {count} listed invitations on this pairing?', { count: String(shares.length) }),
          ...shares.map(row => row.title ?? row.alias), t('Other pairings are unaffected.')].join('\n'))) return;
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
      {peer.shares.map(share => <div className="mt-2 border-t pt-2 text-xs" key={share.id}>
        {share.requested && <p role="status" className="font-semibold text-amber-600">{t('Collaboration requested')}</p>}
        <div className="font-medium">
          {share.title ?? share.alias}
          {share.runtime && <span className="ml-1.5 rounded bg-slate-100 px-1 py-0.5 text-[10px] dark:bg-slate-800">{share.runtime}</span>}
          {' · '}{share.accepted ? t('Invitation accepted') : t('Awaiting acceptance')}
        </div>
        <p className="text-slate-500">{isPermanentShare(share.expires) ? t('Permanent (until revoked)') : t('Shared until {time}', { time: new Date(share.expires).toLocaleString() })}</p>
        {share.autoParticipate && !share.accepted && <p className="text-blue-600">{t('Auto-enable collaboration on accept')}</p>}
        <code className="block select-all break-all text-[11px] text-slate-400">{share.id}</code>
        <div className="mt-1 flex flex-wrap gap-1.5">
          {share.accepted && <Button size="sm" disabled={busy} variant="secondary" onClick={() => void change(async (client, signal) => {
            const state = await client.permission(peer.binding, share.id, signal);
            if (!state.available && !state.enabled) return t('Isolated execution unavailable');
            const question = state.enabled ? t('Disable sending for this invitation?')
              : t('Allow this participant to send messages to the isolated agent?');
            if (!window.confirm(peer.subject + ' · ' + (share.title ?? share.alias) + '\n' + question)) return '';
            await state.toggle(signal);
            return state.enabled ? t('Sending disabled') : t('Sending enabled');
          })}>{t('Manage sending')}</Button>}
          <Button size="sm" disabled={busy} variant="secondary" onClick={() => {
            const remaining = peer.shares.filter(row => row.id !== share.id && row.alias === share.alias
              && row.accepted && row.expires > Date.now());
            if (window.confirm([peer.subject + ' @ ' + peer.hub + ' · ' + (share.title ?? share.alias),
              t('Other accepted invitations for this chat on this pairing: {count}', { count: String(remaining.length) }),
              t('Other pairings are unaffected.'), t('Revoke this grant?')].join('\n'))) void change(async (client, signal) => {
              await client.revoke(peer.binding, share.id, signal);
              return t('Revoked grant');
            });
          }}>{t('Revoke')}</Button>
        </div>
      </div>)}
    </details>)}

    {settings && [...new Set(settings.recipients.map(peer => peer.hub))].map(hub => {
      const members = settings.recipients.filter(peer => peer.hub === hub);
      return <Button key={hub} size="sm" disabled={busy} variant="ghost" onClick={() => {
        const warning = [hub, ...members.map(peer => peer.subject + ' · ' + peer.binding + ' (' + peer.shares.length + ')'),
          t('Permanently disconnect these pairings? Chat access, layouts and creation will stop. Reconnecting requires new pairing IDs.')];
        if (!window.confirm(warning.join('\n'))) return;
        void change(async (client, signal) => {
          await client.disconnect(hub, members.map(peer => JSON.stringify([peer.binding, peer.subject])), signal);
          return t('Sharing disconnected');
        });
      }}>{t('Disconnect sharing')} · {hub}</Button>;
    })}

    <Button size="sm" disabled={busy} variant="ghost" onClick={() => { setNotice(''); reload(n => n + 1); }}>
      {t('Refresh sharing status')}
    </Button>
    </div>
  );

  if (layout === 'management') {
    const shareFormBody = settings?.node && settings.recipients.length > 0 ? (
      <div className="grid gap-3 text-xs">
        <label className="grid gap-1 font-semibold text-slate-700 dark:text-slate-200">{t('Paired source')}
          <select className={field} name="shareBinding" value={shareBinding} onChange={e => { setShareBinding(e.target.value); setPreview(undefined); }}>
            {settings.recipients.map(peer => <option key={peer.binding} value={peer.binding}>
              {peer.label ? `${peer.label} (${peer.binding})` : `${peer.subject} · ${peer.binding}`}
            </option>)}
          </select>
        </label>
        <label className="grid gap-1 font-semibold text-slate-700 dark:text-slate-200">{t('Filter local chats')}
          <input className={field} name="sessionFilter" value={sessionFilter} onChange={e => setSessionFilter(e.target.value)}
            placeholder={t('Filter local chats')} />
        </label>
        <label className="grid gap-1 font-semibold text-slate-700 dark:text-slate-200">{t('Select a local chat')}
          <select className={field} name="shareSessionKey" value={shareSessionKey} onChange={e => { setShareSessionKey(e.target.value); setPreview(undefined); }}>
            {filteredLocalSessions.length === 0 && <option value="">{t('No local chats available to share.')}</option>}
            {filteredLocalSessions.map(s => <option key={s.sessionKey} value={s.sessionKey}>
              [{s.runtime}] {s.title}
            </option>)}
          </select>
        </label>
        <div className="grid gap-2.5 sm:grid-cols-2">
          <label className="grid gap-1 font-semibold text-slate-700 dark:text-slate-200">{t('Sharing duration')}
            <select className={field} name="shareHours" value={shareHours} onChange={e => { setShareHours(Number(e.target.value) as 0 | 1 | 24 | 168 | 720); setPreview(undefined); }}>
              <option value={0}>{t('Permanent (until revoked)')}</option>
              <option value={720}>{t('30 days')}</option>
              <option value={168}>{t('One week')}</option>
              <option value={24}>{t('24 hours')}</option>
              <option value={1}>{t('1 hour')}</option>
            </select>
          </label>
          <label className="grid gap-1 font-semibold text-slate-700 dark:text-slate-200">{t('Permission level')}
            <select className={field} name="sharePermission" value={shareCollab ? 'collab' : 'ro'} onChange={e => { setShareCollab(e.target.value === 'collab'); setPreview(undefined); }}>
              <option value="ro">{t('Read only (view conversation)')}</option>
              <option value="collab">{t('Collaborate (view + send messages)')}</option>
            </select>
          </label>
        </div>
        {preview && (
          <div className="rounded-xl border border-blue-200/80 bg-blue-50/50 p-3 text-xs dark:border-blue-800/60 dark:bg-blue-950/30">
            <div className="font-semibold">{t('Recipient will see:')} {preview.subject} @ {preview.hub}</div>
            {preview.items.map(item => item.shareable ? <div key={item.sessionKey} className="mt-1">
              <div><strong>[{item.runtime}] {item.title}</strong> · {item.scope === 'collaborate' ? t('Collaborating') : t('View only')}</div>
              <div className="text-slate-500">
                {item.existingAccepted ? t('Already accepted') : item.existingPending ? t('Pending invitation') : null}
              </div>
            </div> : <div key={item.sessionKey} className="mt-1 text-red-600">{item.reason}</div>)}
            <div className="mt-1 text-slate-500">{t('Excludes attachments, tools, and approvals.')}</div>
          </div>
        )}
        {settings.canAddRecipient && (
          <label className="flex items-start gap-2 rounded-lg border border-slate-200/80 px-2.5 py-2 text-xs dark:border-slate-700/70">
            <input
              type="checkbox"
              name="pairAllowFullProxyModal"
              className="mt-0.5"
              checked={pairAllowFullProxy}
              onChange={e => setPairAllowFullProxy(e.target.checked)}
            />
            <span>
              <span className="font-semibold text-slate-700 dark:text-slate-200">{t('Allow full Hub proxy (owned Hubs only)')}</span>
              <span className="block text-[11px] font-normal text-slate-500">{t('Default: shared resources only. Enable only for Hubs you own.')}</span>
            </span>
          </label>
        )}
        <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200/70 pt-3 dark:border-slate-700/70">
          <Button size="sm" variant="secondary" type="button" disabled={busy || !shareBinding || !shareSessionKey} onClick={() => void runPreview()}>
            {t('Preview what recipient sees')}
          </Button>
          <Button size="sm" type="button" disabled={busy || !shareBinding || !shareSessionKey} onClick={sendDynamicShare}>
            {t('Send invitation')}
          </Button>
        </div>
      </div>
    ) : null;

    const pairModalBody = settings && (settings.canAddRecipient || settings.canAddImport) ? (
      <div className="space-y-3 text-xs">
        <p className="rounded-xl bg-slate-100/80 px-3 py-2 text-[11px] leading-relaxed text-slate-600 dark:bg-slate-800/70 dark:text-slate-300">
          {t('Hot pairing takes effect immediately without restart: 1) Copy your pairing card and send it to the partner Hub; 2) Enter the exact same Pairing ID on both Hubs, paste the partner card below, and click Add recipient pairing and/or Add paired source.')}
        </p>
        <label className="grid gap-1 font-semibold text-slate-700 dark:text-slate-200">{t('Paste partner pairing card JSON')}
          <textarea
            className="min-h-24 w-full rounded-xl border border-slate-300/80 bg-transparent p-2.5 font-mono text-xs dark:border-slate-700"
            name="pairJson"
            value={pairJson}
            onChange={e => handlePairJsonChange(e.target.value)}
          />
        </label>
        {parsedPairCard && (
          <div className={parsedPairCard.valid
            ? 'space-y-1.5 rounded-xl border border-emerald-200 bg-emerald-50/75 px-3 py-2 text-[11px] text-emerald-800 dark:border-emerald-500/35 dark:bg-emerald-950/40 dark:text-emerald-300'
            : 'rounded-xl border border-amber-200 bg-amber-50/75 px-3 py-2 text-[11px] text-amber-800 dark:border-amber-500/35 dark:bg-amber-950/40 dark:text-amber-300'}>
            {parsedPairCard.valid ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded-md bg-emerald-600/15 px-1.5 py-0.5 font-mono text-[10px] font-bold">
                    {parsedPairCard.relayOrigin && pairTransport === 'https-signed' ? t('HTTPS Tunnel') : t('Direct mTLS')}
                  </span>
                  <span className="rounded-md bg-blue-600/15 px-1.5 py-0.5 text-[10px] font-bold text-blue-700 dark:text-blue-300">
                    {parsedPairCard.hasRecipient && parsedPairCard.hasImport
                      ? t('Bidirectional')
                      : parsedPairCard.hasImport
                        ? t('Inbound import')
                        : t('Outbound share')}
                  </span>
                </div>
                <p>{trPairingSummary(t, parsedPairCard)}</p>
              </>
            ) : t('Invalid pairing card JSON.')}
          </div>
        )}
        <div className="grid gap-2.5 sm:grid-cols-2">
          <label className="grid gap-1 font-semibold text-slate-700 dark:text-slate-200">
            <span className="flex items-center justify-between gap-2">
              <span>{t('Pairing ID (binding)')}</span>
              {parsedPairCard?.valid && parsedPairCard.suggestedBinding && pairBindingId !== parsedPairCard.suggestedBinding && (
                <button
                  type="button"
                  className="text-[10px] font-bold text-blue-600 hover:underline dark:text-blue-400"
                  onClick={() => setPairBindingId(parsedPairCard.suggestedBinding)}
                >
                  {t('Use suggested')}: {parsedPairCard.suggestedBinding}
                </button>
              )}
            </span>
            <input className={field} name="pairBindingId" value={pairBindingId} onChange={e => setPairBindingId(e.target.value)} placeholder={t('e.g. alice-mac')} />
          </label>
          <label className="grid gap-1 font-semibold text-slate-700 dark:text-slate-200">{t('Display label (optional)')}
            <input className={field} name="pairLabel" value={pairLabel} onChange={e => setPairLabel(e.target.value)} placeholder={t('e.g. Alice · Mac')} />
          </label>
        </div>
        {parsedPairCard?.valid && parsedPairCard.hasImport && parsedPairCard.relayOrigin && (
          <label className="grid gap-1 font-semibold text-slate-700 dark:text-slate-200">
            <span>{t('Connection')}</span>
            <select
              className={field}
              name="pairTransport"
              value={pairTransport}
              onChange={e => setPairTransport(e.target.value === 'https-signed' ? 'https-signed' : 'mtls')}
            >
              <option value="https-signed">{t('HTTPS Tunnel')} · {parsedPairCard.relayOrigin}</option>
              {parsedPairCard.origin && <option value="mtls">{t('Direct mTLS')} · {parsedPairCard.origin}</option>}
            </select>
          </label>
        )}
        {settings.canAddRecipient && (
          <label className="flex items-start gap-2 rounded-lg border border-slate-200/80 px-2.5 py-2 text-xs dark:border-slate-700/70">
            <input
              type="checkbox"
              name="pairAllowFullProxyModal"
              className="mt-0.5"
              checked={pairAllowFullProxy}
              onChange={e => setPairAllowFullProxy(e.target.checked)}
            />
            <span>
              <span className="font-semibold text-slate-700 dark:text-slate-200">{t('Allow full Hub proxy (owned Hubs only)')}</span>
              <span className="block text-[11px] font-normal text-slate-500">{t('Default: shared resources only. Enable only for Hubs you own.')}</span>
            </span>
          </label>
        )}
        <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200/70 pt-3 dark:border-slate-700/70">
          {parsedPairCard?.valid && parsedPairCard.hasRecipient && parsedPairCard.hasImport && settings.canAddRecipient && settings.canAddImport && (
            <Button size="sm" type="button" disabled={busy || !pairBindingId.trim() || !pairJson.trim()} onClick={() => submitPairing('both')}>
              <ArrowLeftRight size={12} /> {t('Pair bidirectional')}
            </Button>
          )}
          {settings.canAddRecipient && (
            <Button
              size="sm"
              variant={parsedPairCard?.valid && parsedPairCard.hasImport && settings.canAddImport ? 'secondary' : 'primary'}
              type="button"
              disabled={busy || !pairBindingId.trim() || !pairJson.trim() || (parsedPairCard?.valid === true && !parsedPairCard.hasRecipient)}
              onClick={() => submitPairing('recipient')}
            >
              {t('Add recipient pairing')}
            </Button>
          )}
          {settings.canAddImport && (
            <Button
              size="sm"
              variant="secondary"
              type="button"
              disabled={busy || !pairBindingId.trim() || !pairJson.trim() || (parsedPairCard?.valid === true && !parsedPairCard.hasImport)}
              onClick={() => submitPairing('import')}
            >
              {t('Add paired source')}
            </Button>
          )}
        </div>
      </div>
    ) : null;

    const managementModal = (open: boolean, title: string, onClose: () => void, content: React.ReactNode) => {
      if (!open || !content) return null;
      const overlay = (
        <div
          className="aod-cp-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-3 backdrop-blur-xs sm:p-5"
          onClick={event => { if (event.target === event.currentTarget) onClose(); }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={title}
            className="aod-cp-modal flex max-h-[88dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-2xl dark:border-slate-700/80 dark:bg-slate-900"
          >
            <div className="flex items-center justify-between gap-2 border-b border-slate-200/75 px-4 py-3 dark:border-slate-700/75">
              <h4 className="text-sm font-black tracking-tight text-slate-950 dark:text-slate-100">{title}</h4>
              <button
                type="button"
                aria-label={t('Close')}
                onClick={onClose}
                className="grid h-7 w-7 place-items-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X size={15} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">{content}</div>
          </div>
        </div>
      );
      return typeof document !== 'undefined' ? createPortal(overlay, document.body) : overlay;
    };

    return (
      <div className="space-y-4">
        {notice && <p role="status" className="select-text rounded-xl bg-blue-50 px-3 py-2 text-xs font-medium text-blue-800 dark:bg-blue-950/50 dark:text-blue-200">{notice}</p>}
        {unavailable && <p role="alert" className="text-xs text-red-600">{t('Sharing settings unavailable.')}</p>}
        {managementTopologyLayout}
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3 rounded-2xl border border-slate-200/80 bg-white/70 p-3.5 dark:border-slate-700/70 dark:bg-slate-900/40">
            <h4 className="text-xs font-black uppercase tracking-[0.14em] text-slate-600 dark:text-slate-300">
              {t('Mounted Chats & Inbox')}
            </h4>
            {inboxSection}
            {mountedList}
          </div>
          <div className="space-y-3 rounded-2xl border border-slate-200/80 bg-white/70 p-3.5 dark:border-slate-700/70 dark:bg-slate-900/40">
            <h4 className="text-xs font-black uppercase tracking-[0.14em] text-slate-600 dark:text-slate-300">
              {t('Active Pairings & Grants')}
            </h4>

            {/* Paired Import Sources */}
            {settings && settings.imports.length > 0 && (
              <div className="space-y-1.5 text-xs">
                <div className="font-bold text-slate-700 dark:text-slate-200">{t('Paired sources')}</div>
                {settings.imports.map(src => {
                  const offline = inbox?.offlineBindings.includes(src.binding) ?? false;
                  return (
                    <div key={src.binding} className="rounded-xl border border-slate-200/80 bg-white/80 px-2.5 py-2 dark:border-slate-700/70 dark:bg-slate-900/60">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5 font-semibold">
                            <span className="truncate">{src.label ? `${src.label} (${src.binding})` : src.binding}</span>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                              {src.transport === 'https-signed' ? t('HTTPS') : t('mTLS')}
                            </span>
                            <span className={offline
                              ? 'rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                              : 'rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'}>
                              {offline ? t('Offline') : t('Online')}
                            </span>
                          </div>
                          {src.origin && <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">{src.origin}</div>}
                        </div>
                        {src.dynamic && (
                          <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
                            if (!window.confirm(t('Remove this paired source? You will no longer receive invitations or updates from it.'))) return;
                            void change(async (client, signal) => {
                              await client.removeImportPairing(src.binding, signal);
                              if (!signal.aborted) onAccepted();
                              return t('Paired source removed.');
                            });
                          }}>{t('Remove paired source')}</Button>
                        )}
                      </div>
                      {!offline && renderDirectCreationControls(src.binding)}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Per-recipient active shares & controls */}
            {settings?.recipients.map(peer => (
              <details key={peer.binding} className="rounded-xl border border-slate-200/80 bg-white/70 p-2.5 text-xs dark:border-slate-700/70 dark:bg-slate-900/50">
                <summary className="cursor-pointer font-bold text-slate-800 dark:text-slate-100">
                  {peer.label ? `${peer.label} (${peer.binding})` : peer.binding} · {peer.shares.length}
                  <span className={peer.allowFullProxy
                    ? 'ml-1.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                    : 'ml-1.5 rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300'}>
                    {peer.allowFullProxy ? t('Full proxy') : t('Shared only')}
                  </span>
                </summary>
                <p className="mt-1 break-all text-xs text-slate-500">{peer.subject} · {peer.hub}</p>
                {peer.dynamic && (
                  <label className="mt-1.5 flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
                    <input
                      type="checkbox"
                      name={`allowFullProxyMgmt-${peer.binding}`}
                      checked={peer.allowFullProxy}
                      disabled={busy}
                      onChange={e => {
                        const next = e.target.checked;
                        if (next && !window.confirm(t('Enable full Hub proxy for this recipient? Only enable for Hubs you own.'))) return;
                        void change(async (client, signal) => {
                          await client.setRecipientFullProxy(peer.binding, next, signal);
                          return next ? t('Full Hub proxy enabled.') : t('Full Hub proxy disabled.');
                        });
                      }}
                    />
                    <span>{t('Allow full Hub proxy (owned Hubs only)')}</span>
                  </label>
                )}
                {peer.dynamic && (
                  <label className="mt-1.5 flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
                    <input
                      type="checkbox"
                      name={`allowDirectCreationMgmt-${peer.binding}`}
                      checked={Boolean(peer.creationPolicy?.enabled)}
                      disabled={busy}
                      onChange={e => {
                        const next = e.target.checked;
                        void change(async (client, signal) => {
                          await client.setRecipientCreationPolicy(peer.binding, next ? {
                            enabled: true,
                            allowedRuntimes: ['codex', 'antigravity'],
                            maxSessionsPerDay: 5,
                            maxActiveSessions: 3,
                            autoParticipate: true,
                            defaultShareHours: 0,
                          } : null, signal);
                          return next ? t('Direct session creation enabled.') : t('Direct session creation disabled.');
                        });
                      }}
                    />
                    <span>{t('Allow direct session creation (quota limited)')}</span>
                  </label>
                )}
                {peer.dynamic && <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
                  if (!window.confirm(t('Permanently disconnect these pairings? Chat access, layouts and creation will stop. Reconnecting requires new pairing IDs.'))) return;
                  void change(async (client, signal) => {
                    await client.removeRecipientPairing(peer.binding, signal);
                    return t('Pairing removed.');
                  });
                }}>{t('Remove pairing')}</Button>}
                <form className="mt-2 flex items-end gap-1.5" key={JSON.stringify([settings.subject, peer.hub, peer.subject, peer.group])} onSubmit={event => {
                  event.preventDefault();
                  const group = String(new FormData(event.currentTarget).get('group')).trim();
                  void change(async (client, signal) => {
                    await client.saveContact(peer, group, signal);
                    return t('Contact list updated.');
                  });
                }}>
                  <label className="flex-1 text-xs">{t('Contact group')}<input className={field} name="group" maxLength={64} defaultValue={peer.group} /></label>
                  <Button size="sm" disabled={busy}>{t('Save contact')}</Button>
                </form>
                {peer.shares.length > 1 && <Button size="sm" className="mt-2" disabled={busy} variant="secondary" onClick={() => {
                  const shares = peer.shares;
                  if (!window.confirm([peer.subject + ' @ ' + peer.hub,
                    t('Revoke the {count} listed invitations on this pairing?', { count: String(shares.length) }),
                    ...shares.map(row => row.title ?? row.alias), t('Other pairings are unaffected.')].join('\n'))) return;
                  void change(async (client, signal) => {
                    let confirmed = 0;
                    for (const row of shares) {
                      if (signal.aborted) break;
                      try { await client.revoke(peer.binding, row.id, signal); confirmed++; }
                      catch { /* Reconcile against refreshed inventory */ }
                    }
                    return t('Revocations confirmed: {confirmed}/{total}', { confirmed: String(confirmed), total: String(shares.length) });
                  });
                }}>{t('Revoke listed invitations')}</Button>}
                {peer.shares.map(share => (
                  <div className="mt-2 border-t border-slate-200/70 pt-2 text-xs dark:border-slate-700/70" key={share.id}>
                    {share.requested && <p role="status" className="font-semibold text-amber-600">{t('Collaboration requested')}</p>}
                    <div className="font-medium">
                      {share.title ?? share.alias}
                      {share.runtime && <span className="ml-1.5 rounded bg-slate-100 px-1 py-0.5 text-[10px] dark:bg-slate-800">{share.runtime}</span>}
                      {' · '}{share.accepted ? t('Invitation accepted') : t('Awaiting acceptance')}
                    </div>
                    <p className="text-slate-500">{isPermanentShare(share.expires) ? t('Permanent (until revoked)') : t('Shared until {time}', { time: new Date(share.expires).toLocaleString() })}</p>
                    {share.autoParticipate && !share.accepted && <p className="text-blue-600">{t('Auto-enable collaboration on accept')}</p>}
                    <code className="block select-all break-all text-[11px] text-slate-400">{share.id}</code>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {share.accepted && <Button size="sm" disabled={busy} variant="secondary" onClick={() => void change(async (client, signal) => {
                        const state = await client.permission(peer.binding, share.id, signal);
                        if (!state.available && !state.enabled) return t('Isolated execution unavailable');
                        const question = state.enabled ? t('Disable sending for this invitation?')
                          : t('Allow this participant to send messages to the isolated agent?');
                        if (!window.confirm(peer.subject + ' · ' + (share.title ?? share.alias) + '\n' + question)) return '';
                        await state.toggle(signal);
                        return state.enabled ? t('Sending disabled') : t('Sending enabled');
                      })}>{t('Manage sending')}</Button>}
                      <Button size="sm" disabled={busy} variant="secondary" onClick={() => {
                        const remaining = peer.shares.filter(row => row.id !== share.id && row.alias === share.alias
                          && row.accepted && row.expires > Date.now());
                        if (window.confirm([peer.subject + ' @ ' + peer.hub + ' · ' + (share.title ?? share.alias),
                          t('Other accepted invitations for this chat on this pairing: {count}', { count: String(remaining.length) }),
                          t('Other pairings are unaffected.'), t('Revoke this grant?')].join('\n'))) void change(async (client, signal) => {
                          await client.revoke(peer.binding, share.id, signal);
                          return t('Revoked grant');
                        });
                      }}>{t('Revoke')}</Button>
                    </div>
                  </div>
                ))}
              </details>
            ))}

            {/* Advanced federation tools */}
            {settings && (settings.publishers.length > 0 || settings.node || settings.recipients.length > 0) && (
              <details className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-2.5 text-xs dark:border-slate-700/70 dark:bg-slate-800/40">
                <summary className="cursor-pointer font-bold text-slate-600 dark:text-slate-300">
                  {t('Advanced federation tools')}
                </summary>
                <div className="mt-2.5 space-y-2.5">
                  {settings.publishers.length > 0 && (
                    <details className="rounded-lg border border-slate-200/80 bg-white/80 p-2 dark:border-slate-700/70 dark:bg-slate-900/50">
                      <summary className="cursor-pointer text-xs font-semibold text-slate-700 dark:text-slate-200">{t('Accept by invitation ID')}</summary>
                      <form className="mt-2 grid gap-2" onSubmit={event => {
                        event.preventDefault();
                        const data = new FormData(event.currentTarget);
                        void change(async (client, signal) => {
                          await client.accept(String(data.get('publisher')), String(data.get('invite')).trim(), signal);
                          if (!signal.aborted) {
                            onAccepted();
                            window.dispatchEvent(new CustomEvent('aod:mount-changed', { detail: { epoch: recoveryEpoch() } }));
                          }
                          return t('Shared chat added.');
                        });
                      }}>
                        <label className="text-xs">{t('Paired source')}<select className={field} name="publisher">
                          {settings.publishers.map(name => <option key={name}>{name}</option>)}
                        </select></label>
                        <label className="text-xs">{t('Invitation ID')}<input name="invite" className={field} autoComplete="off" required maxLength={36} /></label>
                        <Button size="sm" disabled={busy}>{t('Accept invitation')}</Button>
                      </form>
                      <form className="mt-3 grid gap-2 border-t pt-2" onSubmit={redeem}>
                        <label className="text-xs">{t('Paired source')}<select name="source" className={field}>
                          {settings.publishers.map(name => <option key={name}>{name}</option>)}
                        </select></label>
                        <label className="text-xs">{t('Creation invitation ID')}<input name="code" autoComplete="off" className={field} required maxLength={36} /></label>
                        <Button size="sm" variant="secondary" disabled={busy}>{t('Create or recover conversation')}</Button>
                      </form>
                      {created && <div className="mt-2"><Transcript key={created} id={created} /></div>}
                    </details>
                  )}

                  {settings.node && (
                    <details onToggle={event => setManage(event.currentTarget.open)}
                      className="rounded-lg border border-slate-200/80 bg-white/80 p-2 dark:border-slate-700/70 dark:bg-slate-900/50">
                      <summary className="cursor-pointer font-semibold text-slate-700 dark:text-slate-200">{t('Creation invitations')}</summary>
                      {inventoryError && <p role="alert">{t('Sharing settings unavailable.')}</p>}
                      {manage && !inventory && !inventoryError && <p role="status">{t('Loading shared chats…')}</p>}
                      {inventory && (inventory.profiles.length ? <form className="mt-2 grid gap-2" onSubmit={issue}>
                        <label className="text-xs">{t('Isolated profile')}<select name="profile" className={field}>
                          {inventory.profiles.map(name => <option key={name}>{name}</option>)}
                        </select></label>
                        <fieldset><legend className="text-xs">{t('Choose 1 to 32 contacts.')}</legend>
                          <label className="text-xs">{t('Replace selection by Hub')}
                            <select className={field} name="hubGroupSelector" value="" onChange={event => {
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
                          {settings.recipients.map(peer => <label key={JSON.stringify([peer.hub, peer.subject, peer.binding])} className="block break-all text-xs">
                            <input type="checkbox" name="contacts" data-group={peer.group} data-hub={peer.hub} value={peer.binding} /> {peer.label ?? peer.subject} · {peer.binding}
                          </label>)}
                        </fieldset>
                        <label className="text-xs">{t('Sharing duration')}<select name="duration" className={field}>
                          <option value="1">{t('1 hour')}</option><option value="24">{t('24 hours')}</option>
                        </select></label>
                        <p className="text-xs text-slate-500">{t('Each invitation creates one new conversation. Reading ends at expiry. Sending requires separate permission.')}</p>
                        <Button size="sm" disabled={busy || !settings.recipients.length}>{t('Issue invitations')}</Button>
                      </form> : <p className="mt-1 text-xs text-slate-500">{t('Isolated execution unavailable')}</p>)}
                      {inventory?.offers.map(row => <article key={row.id} className="mt-2 border-t pt-2 break-all text-xs">
                        <strong>{row.subject} · {row.binding} · {row.profile}</strong>
                        <p>{row.status === 'active' ? t('Active invitation') : row.status === 'expired' ? t('Invitation expired')
                          : row.status === 'revoked' ? t('Revoked grant') : t('Isolated execution unavailable')} · {' '}
                          {row.outcome === 'created' ? t('Conversation created') : row.outcome === 'unknown' ? t('Creation unconfirmed') : t('Unused invitation')}</p>
                        <p>{isPermanentShare(row.expires) ? t('Permanent (until revoked)') : t('Shared until {time}', { time: new Date(row.expires).toLocaleString() })}</p>
                        <code className="block select-all">{row.id}</code>
                        {(row.status === 'active' || row.status === 'unavailable') && <Button size="sm" variant="secondary"
                          value={row.id} onClick={retire} disabled={busy}>{t('Revoke')}</Button>}
                      </article>)}
                      {inventory?.next && <Button size="sm" disabled={busy} onClick={() => setBefore(inventory.next!)}>{t('Older invitations')}</Button>}
                      {before > 0 && <Button size="sm" disabled={busy} onClick={() => setBefore(0)}>{t('Latest invitations')}</Button>}
                    </details>
                  )}

                  {[...new Set(settings.recipients.map(peer => peer.hub))].map(hub => {
                    const members = settings.recipients.filter(peer => peer.hub === hub);
                    return (
                      <Button key={hub} size="sm" disabled={busy} variant="ghost" onClick={() => {
                        const warning = [hub, ...members.map(peer => peer.subject + ' · ' + peer.binding + ' (' + peer.shares.length + ')'),
                          t('Permanently disconnect these pairings? Chat access, layouts and creation will stop. Reconnecting requires new pairing IDs.')];
                        if (!window.confirm(warning.join('\n'))) return;
                        void change(async (client, signal) => {
                          await client.disconnect(hub, members.map(peer => JSON.stringify([peer.binding, peer.subject])), signal);
                          return t('Sharing disconnected');
                        });
                      }}>{t('Disconnect sharing')} · {hub}</Button>
                    );
                  })}
                </div>
              </details>
            )}
          </div>
        </div>
        {managementModal(pairingOpen, t('Pair Hub'), () => setPairingOpen(false), pairModalBody)}
        {managementModal(sharePanelOpen, t('Share a local chat'), () => setSharePanelOpen(false), shareFormBody)}
      </div>
    );
  }

  return (
    <div className="space-y-2.5 break-words text-sm">
      {notice && <p role="status" className="select-text rounded-md bg-blue-50 px-2.5 py-1.5 text-xs text-blue-800 dark:bg-blue-950/50 dark:text-blue-200">{notice}</p>}
      {unavailable && <p role="alert" className="text-xs text-red-600">{t('Sharing settings unavailable.')}</p>}
      {inboxSection}
      {controlsSection}
    </div>
  );
}
