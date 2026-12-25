import { useCallback, useMemo, useState } from 'react';
import { Download, Package } from 'lucide-react';
import type { ChatMessage } from '@agentopsdeck/shared';
import { downloadMediaUrl, recoveryScope, sourcePreviewApproval, triggerNativeDownload } from '../api';
import { rewriteFederatedApiPath, useFederatedBinding } from '../lib/federated-scope';
import { useI18n } from '../lib/i18n';

type ArtifactTarget = {
  url: string;
  path: string;
  name: string;
  mimeType?: string | undefined;
};

export function ArtifactDownloadBar({ media }: { media: ChatMessage['media'] }) {
  const { t: tr } = useI18n();
  const fedBinding = useFederatedBinding();
  const targets = useMemo<ArtifactTarget[]>(() => {
    if (!media?.length) return [];
    const seen = new Set<string>();
    const items: ArtifactTarget[] = [];
    for (const item of media) {
      const ref = item.artifactReference;
      if (!ref || !item.url || item.url.includes('/shared/')) continue;
      if (item.url.includes('/federation/') && !item.url.startsWith('/api/hub/v1/federation/proxy/')) continue;
      if (seen.has(ref.path)) continue;
      seen.add(ref.path);
      items.push({ url: rewriteFederatedApiPath(item.url, fedBinding), path: ref.path, name: item.name, mimeType: item.mimeType });
    }
    return items;
  }, [media, fedBinding]);

  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');

  const approveAndDownload = useCallback(async (items: ArtifactTarget[], mode: string) => {
    if (!items.length || busy) return;
    const scope = recoveryScope();
    setBusy(mode);
    setError('');
    let lastError = '';
    try {
      for (const target of items) {
        if (scope !== recoveryScope()) return;
        try {
          await sourcePreviewApproval(target.url, true);
          if (scope !== recoveryScope()) return;
          if (!triggerNativeDownload(target.url, target.name, target.mimeType)) {
            const blob = await downloadMediaUrl(target.url);
            if (scope !== recoveryScope()) return;
            const objectUrl = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = objectUrl;
            anchor.download = target.name || 'download';
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
          }
        } catch (err) {
          lastError = err instanceof Error && err.message
            ? err.message
            : tr('Could not approve download. Check file exists and is non-sensitive.');
        }
      }
      if (lastError && scope === recoveryScope()) setError(lastError);
    } finally {
      setBusy(null);
    }
  }, [busy, tr]);

  if (!targets.length) return null;

  const isSingle = targets.length === 1;
  const first = targets[0]!;

  return (
    <div className="artifact-download-bar" role="region" aria-label={tr('Approve & download')}>
      <div className="artifact-download-bar-row">
        <span className="artifact-download-bar-icon" aria-hidden="true">
          <Package size={13} />
        </span>
        <div className="artifact-download-bar-text">
          <strong title={isSingle ? first.path : undefined}>
            {isSingle ? first.name : tr('{count} files ready to approve & download', { count: targets.length })}
          </strong>
          <span className="artifact-download-bar-note">
            {tr('Temporary download access, up to 1 hour.')}
          </span>
        </div>
        <div className="artifact-download-bar-actions">
          {!isSingle ? (
            <button
              type="button"
              className="artifact-download-bar-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded(value => !value)}
            >
              {tr(expanded ? 'Hide files' : 'Show files')}
            </button>
          ) : null}
          <button
            type="button"
            className="artifact-download-bar-btn"
            disabled={busy !== null}
            onClick={() => void approveAndDownload(targets, 'all')}
          >
            <Download size={12} aria-hidden="true" />
            <span>
              {busy === 'all'
                ? tr('Allowing preview…')
                : tr(isSingle ? 'Approve & download' : 'Approve & download all')}
            </span>
          </button>
        </div>
      </div>

      {!isSingle && expanded ? (
        <ul className="artifact-download-bar-list">
          {targets.map(target => (
            <li key={target.url}>
              <span className="artifact-download-bar-file" title={target.path}>
                {target.name}
              </span>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void approveAndDownload([target], target.url)}
              >
                {tr(busy === target.url ? 'Allowing preview…' : 'Approve & download')}
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {error ? <p className="artifact-download-bar-error" role="alert">{error}</p> : null}
    </div>
  );
}
