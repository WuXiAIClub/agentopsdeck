import { useCallback, useEffect, useMemo, useState } from 'react';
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

export function SourcePreviewApprovalBar({ media }: { media: ChatMessage['media'] }) {
  const { t: tr } = useI18n();
  const scope = recoveryScope();
  const fedBinding = useFederatedBinding();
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
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!targets.length) return;
    const notify = () => setTick(value => value + 1);
    const unsubscribes = targets.flatMap(target => target.keys.map(key => sourcePreviewCache.subscribe(key, notify)));
    return () => { for (const unsubscribe of unsubscribes) unsubscribe(); };
  }, [targets]);

  const pending = useMemo(() => {
    void tick;
    return targets.filter(target => target.keys.some(key => sourcePreviewCache.peek(key)?.canApprove === true));
  }, [targets, tick]);

  const approveTargets = useCallback(async (items: ApprovalTarget[], mode: string) => {
    if (!items.length || busy) return;
    const activeScope = recoveryScope();
    setBusy(mode);
    setError('');
    setProgress(items.length > 1 ? { done: 0, total: items.length } : null);
    let lastError = '';
    try {
      for (let i = 0; i < items.length; i++) {
        if (activeScope !== recoveryScope()) return;
        const target = items[i]!;
        try {
          await sourcePreviewApproval(target.url, true);
          if (activeScope !== recoveryScope()) return;
          await Promise.all(
            target.keys.map(key => sourcePreviewCache.load(key, signal => sourcePreviewUrl(target.url, signal), true)),
          );
        } catch (err) {
          lastError = err instanceof Error ? err.message : tr('Source approval was not confirmed.');
        }
        if (items.length > 1) setProgress({ done: i + 1, total: items.length });
      }
      if (lastError && activeScope === recoveryScope()) setError(lastError);
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }, [busy, tr]);

  if (!pending.length) return null;

  const isSingle = pending.length === 1;
  const first = pending[0]!;
  const isAllBusy = busy === 'all';

  return (
    <div className="source-approval-bar" role="region" aria-label={tr('Preview permission required')}>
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
              ? (progress ? tr('Allowing ({done}/{total})…', progress) : tr('Allowing preview…'))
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
