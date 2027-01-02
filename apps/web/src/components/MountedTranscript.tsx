import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowDown, RefreshCcw, X } from 'lucide-react';
import { ApiResponseError, openMountedSessions, recoveryEpoch, subscribeRecoveryScope } from '../api';
import { useI18n } from '../lib/i18n';
import type { MountMeta } from '../lib/mounted-sessions';
import { mountedReads } from '../lib/mounted-reads';
import { DesktopMessageWithTools, DesktopToolTimeline, MarkdownText, MessageReadingActions, ToolDetailFetcherContext, desktopMessageItems } from './messages';
import { FederatedNativeComposer, type FederatedAttachment } from './FederatedNativeComposer';
import { MountedSessionControls } from './MountedSessionControls';
import { SessionHubAutoScrollContext } from './AutoScrollControl';
import { SessionCodePreviewContext, useSessionCodePreviewProvider } from '../lib/code-preview-collapse';
import { Button } from './ui/button';

type Client = Awaited<ReturnType<typeof openMountedSessions>>;
type Page = Awaited<ReturnType<Client['messages']>>;
type Writer = NonNullable<Awaited<ReturnType<Client['writer']>>>;

function SharedComposer({
  writer,
  running = false,
  activeRunId,
  capabilities,
  onMutated,
}: {
  writer: Writer;
  running?: boolean;
  activeRunId?: string | undefined;
  capabilities?: { attachments: boolean; compact: boolean; interrupt: boolean } | undefined;
  onMutated?: () => void;
}) {
  const { t } = useI18n();
  const [draft, edit] = useState('');
  const [attachments, setAttachments] = useState<FederatedAttachment[]>([]);
  const [notice, report] = useState('');
  const [error, setError] = useState('');
  const [busy, pending] = useState(false);
  const active = useRef<AbortController | null>(null);
  const request = useRef<{ signature: string; id: string } | null>(null);
  const [tracking, track] = useState<string>();
  useEffect(() => () => active.current?.abort(), []);
  async function reconcile(id: string, signal: AbortSignal) {
    const state = await writer.receipt(id, signal);
    if (signal.aborted) return;
    if (request.current?.id === id) {
      request.current = null;
      edit('');
      setAttachments([]);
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
    if ((!draft.trim() && !attachments.length) || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    pending(true);
    report('');
    setError('');
    const mediaPayload = attachments.map(({ name, mimeType, dataUrl, size }) => ({ name, mimeType, dataUrl, size }));
    const signature = JSON.stringify([draft, mediaPayload.map(m => [m.name, m.size])]);
    try {
      if (request.current?.signature !== signature) request.current = { signature, id: crypto.randomUUID() };
      const id = request.current.id;
      try {
        await writer.command('send', { text: draft, ...(mediaPayload.length ? { media: mediaPayload } : {}) }, id, controller.signal);
        if (controller.signal.aborted) return;
        request.current = null;
        edit('');
        setAttachments([]);
        track(undefined);
        onMutated?.();
        return;
      } catch (err) {
        if (err instanceof ApiResponseError && err.status === 404 && !mediaPayload.length) {
          track(id);
          await writer.submit(draft, id, controller.signal);
          if (controller.signal.aborted) return;
          request.current = null;
          edit('');
          report(t('Queued for the shared agent'));
          await reconcile(id, controller.signal).catch(() => undefined);
          return;
        }
        throw err;
      }
    } catch (err) {
      if (!controller.signal.aborted && err instanceof ApiResponseError && err.status === 429) {
        track(undefined);
        request.current = null;
        setError(t('Daily collaboration limit reached'));
      } else if (!controller.signal.aborted) {
        setError(t('Delivery unconfirmed. Retry unchanged to reuse the request.'));
      }
    } finally {
      active.current = null;
      if (!controller.signal.aborted) pending(false);
    }
  }
  async function runControl(action: 'stop' | 'compact') {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    pending(true);
    report('');
    setError('');
    try {
      await writer.command(
        action,
        action === 'stop' && activeRunId ? { expectedRunId: activeRunId } : {},
        crypto.randomUUID(),
        controller.signal,
      );
      if (!controller.signal.aborted) {
        report(action === 'stop' ? t('Stop current run') : t('Compact session'));
        onMutated?.();
      }
    } catch {
      if (!controller.signal.aborted) setError(t('Could not confirm the change. Check sharing status before trying again.'));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) pending(false);
    }
  }
  return <FederatedNativeComposer
    draft={draft}
    onDraftChange={edit}
    attachments={attachments}
    onAttachmentsChange={setAttachments}
    busy={busy}
    running={running}
    canAttach={capabilities?.attachments !== false}
    canCompact={capabilities?.compact === true}
    canInterrupt={capabilities?.interrupt !== false}
    notice={notice}
    error={error}
    onSubmit={submit}
    onStop={() => runControl('stop')}
    onCompact={() => runControl('compact')}
    extraFooter={<>
      {writer.budget && <p className="mt-1 px-2 text-[11px] text-slate-500">{t('Paid by {payer} · {left}/{limit} turns left today (UTC)', {
        payer: writer.budget.payer, left: String(writer.budget.remaining), limit: String(writer.budget.turnsPerDay),
      })}</p>}
      {tracking && <div className="mt-1 px-1"><Button size="sm" type="button" variant="ghost" disabled={busy} onClick={() => void checkReceipt()}>{t('Check delivery')}</Button></div>}
    </>}
  />;
}

const sharedRead = mountedReads<[Page, Writer | undefined]>();

function RequestAccess({ id, available }: { id: string; available: boolean }) {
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
  return <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-slate-50/80 px-2.5 py-1.5 text-xs dark:border-slate-700/70 dark:bg-slate-900/50">
    <span className="text-slate-600 dark:text-slate-300">{t('View only')}</span>
    {available && <Button size="sm" variant="secondary" disabled={state === 'sending' || state === 'sent'} onClick={() => void ask()}>
      {state === 'sent' ? t('Collaboration requested') : t('Request collaboration')}
    </Button>}
    {state === 'failed' && <p role="alert" className="w-full text-red-600">{t('Request unconfirmed. Ask the owner if sending is available.')}</p>}
  </div>;
}

export function Transcript({ id, desktop = false }: { id: string; desktop?: boolean }) {
  const epoch = useSyncExternalStore(subscribeRecoveryScope, recoveryEpoch);
  return <ScopedTranscript key={JSON.stringify([epoch, id])} epoch={epoch} id={id} desktop={desktop} />;
}

type SnapshotData = Awaited<ReturnType<Client['snapshot']>>;

function ScopedTranscript({ epoch, id, desktop }: { epoch: number; id: string; desktop: boolean }) {
  const { t } = useI18n();
  const [refresh, setRefresh] = useState(0);
  const position = useRef<Page | undefined>(undefined);
  const legacyOnly = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const initialScrollDoneRef = useRef(false);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [page, setPage] = useState<Page>();
  const [snapshot, setSnapshot] = useState<SnapshotData>();
  const [meta, setMeta] = useState<MountMeta>();
  const [writer, setWriter] = useState<Writer>();
  const [failed, fail] = useState(false);
  const [busy, loading] = useState(true);
  const hubAutoScroll = useContext(SessionHubAutoScrollContext);
  const [localAutoScroll, setLocalAutoScroll] = useState(true);
  const autoScroll = hubAutoScroll ? hubAutoScroll.enabled : localAutoScroll;
  const toggleAutoScroll = hubAutoScroll ? hubAutoScroll.toggle : () => setLocalAutoScroll(v => !v);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);

  const renderedItems = useMemo(
    () => (snapshot ? desktopMessageItems(snapshot.messages) : []),
    [snapshot?.messages],
  );
  const matchIds = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !snapshot) return [];
    return snapshot.messages
      .filter(m => (m.text ?? '').toLowerCase().includes(q))
      .map(m => m.id);
  }, [searchQuery, snapshot]);
  useEffect(() => { setActiveMatchIndex(0); }, [searchQuery]);
  useEffect(() => {
    const targetId = matchIds[activeMatchIndex];
    if (!targetId || !scrollRef.current) return;
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(targetId)
      : targetId.replace(/["\\]/g, '\\$&');
    const node = scrollRef.current.querySelector<HTMLElement>(`[data-mounted-msg-id="${escaped}"]`);
    node?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [matchIds, activeMatchIndex]);
  const fetchToolDetail = useCallback(async (_sessionKey: string, messageId: string, signal: AbortSignal) => {
    const client = await openMountedSessions(true);
    return client.toolDetail(id, messageId, signal);
  }, [id]);

  const contentSignature = snapshot
    ? `${snapshot.revision}:${snapshot.messages.length}:${snapshot.messages[snapshot.messages.length - 1]?.id ?? ''}:${snapshot.messages[snapshot.messages.length - 1]?.text.length ?? 0}`
    : `${page?.messages.length ?? 0}:${page?.messages[page.messages.length - 1]?.sequence ?? 0}`;

  useEffect(() => {
    const el = scrollRef.current;
    const hasContent = Boolean(snapshot?.messages.length || page?.messages.length);
    if (!el || !hasContent) return;
    if (!autoScroll && initialScrollDoneRef.current) {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      setShowJumpLatest(distance > 120);
      return;
    }
    if (!initialScrollDoneRef.current || stickBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      initialScrollDoneRef.current = true;
      setShowJumpLatest(false);
    } else {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      setShowJumpLatest(distance > 120);
    }
  }, [contentSignature, autoScroll]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!autoScroll || !stickBottomRef.current) return;
      if (window.getSelection()?.isCollapsed === false) return;
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distance > 1) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [autoScroll, contentSignature]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 72;
    stickBottomRef.current = nearBottom;
    setShowJumpLatest(!nearBottom && distance > 160);
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickBottomRef.current = true;
    setShowJumpLatest(false);
  };

  useEffect(() => {
    const controller = new AbortController();
    void openMountedSessions(true).then(client => client.mountMeta(id, controller.signal))
      .then(info => {
        if (controller.signal.aborted) return;
        setMeta(info);
        const caption = info.title
          ? `${info.title} · ${info.publisherLabel ?? info.publisher}`
          : `${info.publisherLabel ?? info.publisher} · ${info.alias}`;
        window.dispatchEvent(new CustomEvent('aod:mounted-meta', { detail: { id, title: caption, runtime: info.runtime } }));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [epoch, id, refresh]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let retries = 0;
    let lastEtag: string | undefined;
    let hasContent = false;
    let lastWriterCheck = 0;
    let streamUnsupported = false;
    let hasServerParticipation = false;
    const clear = () => {
      position.current = undefined;
      lastEtag = undefined;
      hasContent = false;
      lastWriterCheck = 0;
      setPage(undefined);
      setSnapshot(undefined);
      setWriter(undefined);
    };
    const maybeCheckWriter = (client: Client) => {
      if (hasServerParticipation) return Promise.resolve(undefined);
      if (lastWriterCheck !== 0 && Date.now() - lastWriterCheck < 15_000) return Promise.resolve(undefined);
      return client.writer(id, signal).then(access => {
        lastWriterCheck = Date.now();
        return { ok: true as const, access };
      }).catch(() => ({ ok: false as const, access: undefined }));
    };
    async function read() {
      if (document.hidden || signal.aborted) return;
      try {
        const client = await openMountedSessions(true);
        if (recoveryEpoch() !== epoch) throw new DOMException('Account changed', 'AbortError');
        if (!legacyOnly.current) {
          try {
            const snap = await client.snapshot(id, signal, hasContent ? lastEtag : undefined);
            if (signal.aborted || document.hidden || recoveryEpoch() !== epoch) return;
            if (snap.participation !== undefined) {
              hasServerParticipation = true;
              setWriter(client.writerFromParticipation(id, snap.participation));
            } else {
              const writerResult = await maybeCheckWriter(client);
              if (signal.aborted || document.hidden || recoveryEpoch() !== epoch) return;
              if (writerResult?.ok) setWriter(writerResult.access);
            }
            if (snap.unchanged && hasContent) {
              if (snap.etag) lastEtag = snap.etag;
              setSnapshot(prev => prev ? {
                ...prev,
                revision: snap.revision,
                running: snap.running,
                ...(snap.activeRunId ? { activeRunId: snap.activeRunId } : {}),
                capabilities: snap.capabilities,
              } : prev);
            } else {
              lastEtag = snap.etag;
              hasContent = true;
              setSnapshot(snap);
              setPage(undefined);
            }
            retries = 0;
            fail(false);
            loading(false);

            // Upgrade to real-time SSE push streaming whenever the peer supports it and we have an ETag.
            if (!streamUnsupported && lastEtag) {
              let needsResync = false;
              const streamController = new AbortController();
              const abortStream = () => streamController.abort(signal.reason);
              signal.addEventListener('abort', abortStream, { once: true });
              const writerTimer = !hasServerParticipation
                ? window.setInterval(() => {
                    if (signal.aborted || document.hidden || hasServerParticipation) return;
                    void openMountedSessions(true)
                      .then(c2 => c2.writer(id, signal))
                      .then(access => {
                        if (!signal.aborted && recoveryEpoch() === epoch) {
                          lastWriterCheck = Date.now();
                          setWriter(access);
                        }
                      })
                      .catch(() => undefined);
                  }, 15_000)
                : undefined;
              try {
                let outcome: 'ended' | 'reset' | 'revoked' | 'unsupported' = 'ended';
                try {
                  outcome = await client.stream(id, lastEtag, streamController.signal, event => {
                    if (signal.aborted || document.hidden || recoveryEpoch() !== epoch) return;
                    if (event.type === 'status') {
                      lastEtag = event.etag;
                      if (event.participation !== undefined) {
                        hasServerParticipation = true;
                        setWriter(client.writerFromParticipation(id, event.participation));
                      }
                      setSnapshot(prev => prev ? {
                        ...prev,
                        revision: event.revision,
                        running: event.running,
                        ...(event.activeRunId ? { activeRunId: event.activeRunId } : {}),
                        capabilities: event.capabilities,
                      } : prev);
                    } else if (event.type === 'delta') {
                      if (event.baseEtag !== lastEtag) {
                        needsResync = true;
                        streamController.abort();
                        return;
                      }
                      lastEtag = event.etag;
                      if (event.participation !== undefined) {
                        hasServerParticipation = true;
                        setWriter(client.writerFromParticipation(id, event.participation));
                      }
                      setSnapshot(prev => {
                        if (!prev) return prev;
                        const mergedMessages = event.upsert.length > 0
                          ? [...prev.messages.slice(0, event.unchangedCount), ...event.upsert]
                          : prev.messages.slice(0, event.total);
                        return {
                          revision: event.revision,
                          etag: event.etag,
                          session: event.session ?? prev.session,
                          messages: mergedMessages,
                          running: event.running,
                          ...(event.activeRunId ? { activeRunId: event.activeRunId } : {}),
                          capabilities: event.capabilities,
                        };
                      });
                    } else if (event.type === 'revoked') {
                      clear();
                      fail(true);
                    }
                  });
                } catch (streamErr) {
                  if (needsResync && !signal.aborted) {
                    outcome = 'reset';
                  } else {
                    throw streamErr;
                  }
                }
                if (signal.aborted || document.hidden || recoveryEpoch() !== epoch) return;
                if (outcome === 'revoked') {
                  clear();
                  fail(true);
                  return;
                }
                if (outcome === 'unsupported') {
                  streamUnsupported = true;
                } else {
                  // Jittered reconnect prevents a thundering herd when a tunnel restarts.
                  const jitterMs = needsResync || outcome === 'reset'
                    ? 50 + Math.floor(Math.random() * 200)
                    : 200 + Math.floor(Math.random() * 500);
                  timer = window.setTimeout(read, jitterMs);
                  return;
                }
              } finally {
                signal.removeEventListener('abort', abortStream);
                if (writerTimer !== undefined) window.clearInterval(writerTimer);
              }
            }

            timer = window.setTimeout(read, snap.running ? 1200 : 2500);
            return;
          } catch (err) {
            if (signal.aborted) return;
            if (err instanceof ApiResponseError && err.status === 404) {
              legacyOnly.current = true;
            } else {
              throw err;
            }
          }
        }
        const previous = position.current;
        const started = performance.now();
        const key = JSON.stringify([epoch, id, previous?.cursor, previous?.checkpoint]);
        const [[value], writerResult] = await Promise.all([
          sharedRead(key, signal, async shared => {
            const c2 = await openMountedSessions(true);
            if (recoveryEpoch() !== epoch) throw new DOMException('Account changed', 'AbortError');
            return Promise.all([c2.messages(id, shared, previous, !!previous), Promise.resolve(undefined)]);
          }),
          maybeCheckWriter(client),
        ]);
        if (signal.aborted || document.hidden || recoveryEpoch() !== epoch) return;
        if (writerResult?.ok) setWriter(writerResult.access);
        position.current = { ...value, messages: [...(previous?.messages ?? []), ...value.messages].slice(-100) };
        hasContent = true;
        setPage(position.current);
        retries = 0;
        fail(false);
        const idle = previous && !value.messages.length && performance.now() - started < 1000;
        timer = window.setTimeout(read, idle ? 3000 : 0);
      } catch (error) {
        if (signal.aborted) return;
        const reset = position.current && error instanceof ApiResponseError && error.status === 409;
        if (reset) {
          position.current = undefined;
          timer = window.setTimeout(read, 0);
          return;
        }
        const revoked = error instanceof ApiResponseError && (error.status === 401 || error.status === 403 || error.status === 404);
        if (revoked) {
          clear();
          fail(true);
          return;
        }
        // Transient network / timeout / 5xx error: keep the last rendered transcript visible
        // and retry silently for the first couple attempts instead of flashing a permission error.
        lastWriterCheck = 0;
        retries++;
        if (!hasContent && retries >= 3) fail(true);
        const baseDelay = Math.min(10_000, 1000 * 2 ** Math.min(retries - 1, 4));
        const delay = Math.round(baseDelay * (0.75 + Math.random() * 0.5));
        timer = window.setTimeout(read, delay);
      } finally { if (!signal.aborted) loading(false); }
    }
    function visibility() {
      if (document.hidden) {
        controller.abort();
        window.clearTimeout(timer);
      } else {
        setRefresh(n => n + 1);
      }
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

  const modelLabel = typeof snapshot?.session?.model === 'string' && snapshot.session.model
    ? snapshot.session.model
    : typeof snapshot?.session?.activeModel === 'string' && snapshot.session.activeModel
      ? snapshot.session.activeModel
      : undefined;
  const loaded = Boolean(snapshot || page);
  const codePreviewState = useSessionCodePreviewProvider(id, 'mounted');

  return <SessionCodePreviewContext.Provider value={codePreviewState}><ToolDetailFetcherContext.Provider value={fetchToolDetail}>
    <div
      data-font-area={desktop ? 'chat' : undefined}
      className={desktop ? 'desktop-session-frame relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden text-sm' : 'max-h-96 overflow-auto border-l-2 pl-3 text-sm'}
      aria-busy={busy}
    >
      {desktop ? (
        <MountedSessionControls
          mountId={id}
          meta={meta}
          session={snapshot?.session}
          writer={writer}
          modelLabel={modelLabel}
          running={snapshot?.running === true}
          autoScroll={autoScroll}
          onToggleAutoScroll={toggleAutoScroll}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          matchCount={matchIds.length}
          activeMatchIndex={activeMatchIndex}
          onPrevMatch={() => setActiveMatchIndex(i => matchIds.length ? (i - 1 + matchIds.length) % matchIds.length : 0)}
          onNextMatch={() => setActiveMatchIndex(i => matchIds.length ? (i + 1) % matchIds.length : 0)}
          onMutated={() => setRefresh(n => n + 1)}
        />
      ) : (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 border-b border-slate-200/70 pb-1.5 text-xs dark:border-slate-700/70">
          <div className="flex min-w-0 items-center gap-1.5">
            <strong className="truncate">{meta?.title ?? meta?.alias ?? (writer ? t('Shared conversations') : t('Shared chats · read only'))}</strong>
            {meta?.runtime && <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">{meta.runtime}</span>}
            {modelLabel && <span className="truncate rounded-md bg-indigo-50 px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">{modelLabel}</span>}
            {snapshot?.running && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
                {t('Running')}
              </span>
            )}
            {meta && <span className="truncate text-slate-500 dark:text-slate-400">{t('From {source}', { source: meta.publisherLabel ?? meta.publisher })}</span>}
          </div>
          <span className={writer ? 'shrink-0 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
            : 'shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300'}>
            {writer ? t('Collaborating') : t('View only')}
          </span>
        </div>
      )}
      <div className={desktop ? 'relative min-h-0 flex-1 overflow-hidden' : ''}>
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className={desktop ? 'message-selection-surface h-full space-y-3 overflow-y-auto px-3 py-3' : 'message-selection-surface space-y-3 py-1'}
        >
          {snapshot
            ? renderedItems.map((item, idx) => {
                if (item.kind === 'toolGroup') {
                  return (
                    <DesktopToolTimeline
                      key={`tool-group-${item.messages[0]?.toolCallId ?? item.messages[0]?.id ?? item.startIndex}`}
                      messages={item.messages}
                    />
                  );
                }
                const matchIdx = matchIds.indexOf(item.message.id);
                const isMatch = matchIdx !== -1;
                const isActiveMatch = isMatch && matchIdx === activeMatchIndex;
                return (
                  <div
                    key={item.message.id}
                    data-mounted-msg-id={item.message.id}
                    className={isActiveMatch
                      ? 'rounded-2xl bg-amber-100/75 ring-2 ring-amber-400'
                      : isMatch
                        ? 'rounded-2xl bg-amber-100/40 ring-1 ring-amber-300/70'
                        : undefined}
                  >
                    <DesktopMessageWithTools
                      message={item.message}
                      attachedTools={item.attachedTools}
                      isRecent={idx >= renderedItems.length - 4}
                      onMediaLoad={undefined}
                      remote
                    />
                  </div>
                );
              })
            : page?.messages.map(row => {
                const isUser = row.role === 'user';
                return <div key={row.sequence} className={`flex min-w-0 items-start ${isUser ? 'justify-end' : 'justify-start'}`}>
                  <article
                    data-message-bubble
                    className={isUser
                      ? 'min-w-0 max-w-[calc(100%-0.75rem)] overflow-hidden rounded-2xl bg-blue-600 px-3 py-2 text-white shadow-sm shadow-blue-600/20 [overflow-wrap:anywhere] xl:max-w-[78%]'
                      : 'min-w-0 max-w-[calc(100%-0.75rem)] overflow-hidden rounded-2xl border border-slate-200/80 bg-white/95 px-3 py-2 text-slate-800 shadow-sm shadow-slate-900/5 [overflow-wrap:anywhere] xl:max-w-[82%] dark:border-slate-700/80 dark:bg-slate-900/85 dark:text-slate-100'}
                  >
                    <MarkdownText text={row.text} tone={isUser ? 'user' : 'default'} remote />
                    <footer className="message-footer">
                      <MessageReadingActions text={row.text} media={undefined} remote />
                    </footer>
                  </article>
                </div>;
              })}
          {failed ? <div role="alert" className="mt-2 flex items-center justify-between gap-2 text-xs text-red-600">
            <span>{t('Shared chat unavailable. Refresh to check access.')}</span>
            <Button size="sm" disabled={busy} onClick={() => setRefresh(n => n + 1)}>{t('Check for new messages')}</Button>
          </div>
            : busy ? <p role="status" className="mt-2 text-xs text-slate-500">{t('Loading shared chats…')}</p>
            : null}
        </div>
        {desktop && showJumpLatest && (
          <button
            type="button"
            onClick={jumpToLatest}
            className="absolute bottom-3 right-3 z-10 inline-flex items-center gap-1 rounded-full border border-slate-200/90 bg-white/95 px-2.5 py-1 text-xs font-semibold text-slate-700 shadow-md backdrop-blur hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <ArrowDown size={13} aria-hidden="true" />
            <span>{t('Jump to latest messages')}</span>
          </button>
        )}
      </div>
      {!writer && loaded && !failed && (
        <div className={desktop ? 'shrink-0 px-3 pb-2.5' : ''}>
          <RequestAccess key={id} id={id} available={meta?.collaborationAvailable ?? true} />
        </div>
      )}
      {writer && (
        <SharedComposer
          key={writer.key}
          writer={writer}
          running={snapshot?.running === true}
          activeRunId={snapshot?.activeRunId}
          capabilities={snapshot?.capabilities}
          onMutated={() => setRefresh(n => n + 1)}
        />
      )}
    </div>
  </ToolDetailFetcherContext.Provider></SessionCodePreviewContext.Provider>;
}
