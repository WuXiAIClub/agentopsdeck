import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Lock } from 'lucide-react';
import type { ChatMessage } from '@agentopsdeck/shared';
import { apiBaseUrl, recoveryScope, sourcePreviewApproval, sourcePreviewUrl } from '../api';
import { rewriteFederatedApiPath, useFederatedBinding } from '../lib/federated-scope';
import { useI18n } from '../lib/i18n';
import { sourcePreviewCache, sourcePreviewCacheKey } from '../lib/source-preview-cache';

type ApprovalTarget = {
  url: string;
  path: string;
  name: string;
  keys: string[];
};

const APPROVAL_CONCURRENCY = 4;

export function SourcePreviewApprovalBar({ media }: { media: ChatMessage['media'] }) {
  const { t: tr } = useI18n();
  const scope = recoveryScope();
  const fedBinding = useFederatedBinding();
  const barRef = useRef<HTMLDivElement>(null);
  const rafNotifyRef = useRef<number | undefined>(undefined);
  const targets = useMemo<ApprovalTarget[]>(() => {
    if (!media?.length) return [];
    const origin = window.location.origin;
    const base = apiBaseUrl();
    const byUrl = new Map<string, ApprovalTarget>();
    for (const item of media) {
      const ref = item.sourceReference;
      if (!ref || !item.url) continue;
      const resolvedUrl = rewriteFederatedApiPath(item.url, fedBinding);
      const isProxy = resolvedUrl.startsWith('/api/hub/v1/federation/proxy/');
      if (!resolvedUrl || resolvedUrl.includes('/shared/') || (resolvedUrl.includes('/federation/') && !isProxy)) continue;
      const key = sourcePreviewCacheKey(origin, base, scope, resolvedUrl, ref.path, ref.line);
      if (!key) continue;
      const existing = byUrl.get(resolvedUrl);
      if (existing) {
        if (!existing.keys.includes(key)) existing.keys.push(key);
      } else {
        byUrl.set(resolvedUrl, {
          url: resolvedUrl,
          path: ref.path,
          name: ref.path.split(/[\\/]/).at(-1) || item.name || ref.path,
          keys: [key],
        });
      }
    }
    return [...byUrl.values()];
  }, [media, scope, fedBinding]);

  const [tick, setTick] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [frozenPending, setFrozenPending] = useState<ApprovalTarget[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!targets.length) return;
    // Coalesce burst cache updates into at most one React re-render per frame.
    const notify = () => {
      if (rafNotifyRef.current !== undefined) return;
      rafNotifyRef.current = requestAnimationFrame(() => {
        rafNotifyRef.current = undefined;
        setTick(value => value + 1);
      });
    };
    const unsubscribes = targets.flatMap(target => target.keys.map(key => sourcePreviewCache.subscribe(key, notify)));
    return () => {
      if (rafNotifyRef.current !== undefined) {
        cancelAnimationFrame(rafNotifyRef.current);
        rafNotifyRef.current = undefined;
      }
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [targets]);

  const livePending = useMemo(() => {
    void tick;
    return targets.filter(target => target.keys.some(key => sourcePreviewCache.peek(key)?.canApprove === true));
  }, [targets, tick]);
  const pending = busy !== null && frozenPending ? frozenPending : livePending;

  const approveTargets = useCallback(async (items: ApprovalTarget[], mode: string) => {
    if (!items.length || busy) return;
    const activeScope = recoveryScope();
    const container = barRef.current?.closest<HTMLElement>('.message-selection-surface');
    const anchor = barRef.current?.closest<HTMLElement>('[data-message-search-id], [data-mounted-msg-id], .desktop-message-with-tools') ?? barRef.current;
    const topBefore = anchor?.getBoundingClientRect().top;
    const restoreAnchor = () => {
      if (!container || !anchor || topBefore === undefined || !anchor.isConnected) return;
      const delta = anchor.getBoundingClientRect().top - topBefore;
      if (Math.abs(delta) > 0.5) {
        container.scrollTop += delta;
      }
    };
    if (container) {
      container.dispatchEvent(new CustomEvent('agentopsdeck:preserve-scroll-anchor', { detail: { durationMs: 1200 } }));
    }

    setBusy(mode);
    setFrozenPending(livePending);
    setError('');
    let lastError = '';
    try {
      for (let i = 0; i < items.length; i += APPROVAL_CONCURRENCY) {
        if (activeScope !== recoveryScope()) return;
        const batch = items.slice(i, i + APPROVAL_CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map(async target => {
            await sourcePreviewApproval(target.url, true);
            if (activeScope !== recoveryScope()) return;
            await Promise.all(
              target.keys.map(key => sourcePreviewCache.load(key, signal => sourcePreviewUrl(target.url, signal), true)),
            );
          }),
        );
        for (const result of results) {
          if (result.status === 'rejected') {
            lastError = result.reason instanceof Error ? result.reason.message : tr('Source approval was not confirmed.');
          }
        }
      }
      if (lastError && activeScope === recoveryScope()) setError(lastError);
    } finally {
      setFrozenPending(null);
      setBusy(null);
      requestAnimationFrame(() => {
        restoreAnchor();
        requestAnimationFrame(restoreAnchor);
      });
    }
  }, [busy, livePending, tr]);

  if (!pending.length) return null;

  const isSingle = pending.length === 1;
  const first = pending[0]!;
  const isAllBusy = busy === 'all';

  return (
    <div ref={barRef} className="source-approval-bar" role="region" aria-label={tr('Preview permission required')}>
      <div className="source-approval-bar-row">
        <span className="source-approval-bar-icon" aria-hidden="true">
          <Lock size={13} />
        </span>
        <div className="source-approval-bar-text">
          <strong>
            {isSingle ? first.name : tr('{count} files need preview permission', { count: pending.length })}
          </strong>
          <span className="source-approval-bar-note">
            {isSingle ? `${tr('Preview permission required')} · ` : ''}
            {tr('Read-only access, up to 1 hour.')}
          </span>
        </div>
        <div className="source-approval-bar-actions">
          {!isSingle ? (
            <button
              type="button"
              className="source-approval-bar-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded(value => !value)}
            >
              {tr(expanded ? 'Hide files' : 'Show files')}
            </button>
          ) : null}
          <button
            type="button"
            className="source-reference-approve source-approval-bar-btn"
            disabled={busy !== null}
            onClick={() => void approveTargets(pending, 'all')}
          >
            {isAllBusy
              ? tr('Allowing preview…')
              : tr(isSingle ? 'Allow preview' : 'Allow all previews')}
          </button>
        </div>
      </div>

      {!isSingle && expanded ? (
        <ul className="source-approval-bar-list">
          {pending.map(target => (
            <li key={target.url}>
              <span className="source-approval-bar-file" title={target.path}>
                {target.name}
              </span>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void approveTargets([target], target.url)}
              >
                {tr(busy === target.url ? 'Allowing preview…' : 'Allow')}
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {error ? <p className="source-approval-bar-error" role="alert">{error}</p> : null}
    </div>
  );
}
