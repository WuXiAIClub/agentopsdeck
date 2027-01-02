import { useI18n, translate } from '../lib/i18n';
import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ChatMessageMedia, SourceReference } from '@agentopsdeck/shared';
import { apiBaseUrl, recoveryScope, sourcePreviewUrl, sourcePreviewApproval } from '../api';
import { rewriteFederatedApiPath, useFederatedBinding } from '../lib/federated-scope';
import { confirmAction } from './ui/confirm';
import { sourcePreviewCache, sourcePreviewCacheKey } from '../lib/source-preview-cache';
import { isMarkdownFile, MarkdownFile } from './MarkdownFile';
import { observeOnceVisible } from '../lib/observe-once';
import { observePreviewRetention } from '../lib/observe-preview-retention';
import { NarrowSourcePreview } from './NarrowSourcePreview';
import { useCodePreviewCollapse } from '../lib/code-preview-collapse';

/** Phrasing elements keep cards valid inside Markdown paragraphs/list items. */
export function SourceReferencePreview(props: {
  reference: SourceReference; media?: ChatMessageMedia | undefined; children: React.ReactNode; className: string; deferApproval?: boolean;
}) {
  const scope = recoveryScope();
  const fedBinding = useFederatedBinding();
  const resolvedUrl = props.media?.url ? rewriteFederatedApiPath(props.media.url, fedBinding) : undefined;
  const resolvedMedia = props.media && resolvedUrl && resolvedUrl !== props.media.url
    ? { ...props.media, url: resolvedUrl }
    : props.media;
  const key = sourcePreviewCacheKey(window.location.origin, apiBaseUrl(), scope, resolvedMedia?.url, props.reference.path, props.reference.line);
  const url = resolvedMedia?.url;
  const prewarm = React.useCallback(() => {
    if (!key || !url || scope !== recoveryScope()) return;
    // Own the read only while the trigger is interested. The mounted preview
    // shares this request/cache; leaving or changing scope releases ownership.
    const release = sourcePreviewCache.subscribe(key, () => {});
    void sourcePreviewCache.load(key, signal => sourcePreviewUrl(url, signal));
    return release;
  }, [key, url, scope]);
  return <NarrowSourcePreview path={props.reference.path} line={props.reference.line} prewarm={prewarm}><InlineSourceReferencePreview {...props} media={resolvedMedia} /></NarrowSourcePreview>;
}

function InlineSourceReferencePreview({ reference, media, children, deferApproval = false }: {
  reference: SourceReference; media?: ChatMessageMedia | undefined; children: React.ReactNode; className: string; deferApproval?: boolean;
}) {
  const { t: tr } = useI18n();
  const root = useRef<HTMLSpanElement>(null);
  const bulkCollapse = useCodePreviewCollapse();
  const bulkGenerationRef = useRef(bulkCollapse.generation);
  const [visible, setVisible] = useState(false), [expanded, setExpanded] = useState(false), [details, setDetails] = useState(false);
  const [collapsed, setCollapsed] = useState(() => bulkCollapse.collapsed);
  const [compactCode, setCompactCode] = useState(false);
  const [approving, setApproving] = useState(false), [approvalError, setApprovalError] = useState('');
  const key = sourcePreviewCacheKey(window.location.origin, apiBaseUrl(), recoveryScope(), media?.url, reference.path, reference.line);
  const subscribe = React.useCallback((listener: () => void) => sourcePreviewCache.subscribe(key, listener), [key]);
  const entry = useSyncExternalStore(subscribe, () => sourcePreviewCache.peek(key));
  const preview = entry?.preview;
  const canMutateApproval = !!(media && !media.url.includes('/shared/') && (!media.url.includes('/federation/') || media.url.startsWith('/api/hub/v1/federation/proxy/')));
  const canApprove = !!(entry?.canApprove && canMutateApproval);
  // Inline line-number gutters participate in tab stops. Keep tabbed sources
  // detailed rather than changing their horizontal geometry during retention.
  const retainDetails = preview?.text.includes('\t') ?? false;
  const error = entry?.error || (visible && !key ? tr('Preview unavailable · refresh the conversation after updating the Hub and Connector.') : '');
  const [copied, setCopied] = useState<'' | 'Copied' | 'Copy unavailable'>('');
  const copy = (text: string) => {
    if (!navigator.clipboard) { setCopied('Copy unavailable'); return; }
    void navigator.clipboard.writeText(text).then(() => setCopied('Copied'), () => setCopied('Copy unavailable'));
  };
  const preserveScrollAnchor = React.useCallback((durationMs = 450) => {
    const el = root.current;
    const container = el?.closest<HTMLElement>('.message-selection-surface');
    if (!el || !container) return;
    // Never fight bottom-follow while the user is already at the latest messages.
    if (container.scrollHeight - container.clientHeight - container.scrollTop <= 140) return;
    container.dispatchEvent(new CustomEvent('agentopsdeck:preserve-scroll-anchor', { detail: { durationMs } }));
    const anchor = el.closest<HTMLElement>('[data-message-search-id], [data-mounted-msg-id], .desktop-message-with-tools') ?? el;
    const topBefore = anchor.getBoundingClientRect().top;
    return () => {
      if (!anchor.isConnected) return;
      if (container.scrollHeight - container.clientHeight - container.scrollTop <= 140) return;
      const delta = anchor.getBoundingClientRect().top - topBefore;
      if (Math.abs(delta) > 0.5) container.scrollTop += delta;
    };
  }, []);
  const hadPreviewRef = useRef(Boolean(preview));
  const pendingRestoreRef = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const hasPreview = Boolean(preview);
    if (hasPreview && !hadPreviewRef.current) {
      const container = root.current?.closest<HTMLElement>('.message-selection-surface');
      if (container && container.scrollHeight - container.clientHeight - container.scrollTop > 140) {
        container.dispatchEvent(new CustomEvent('agentopsdeck:preserve-scroll-anchor', { detail: { durationMs: 400 } }));
      }
    }
    hadPreviewRef.current = hasPreview;
    const restore = pendingRestoreRef.current;
    if (restore) {
      pendingRestoreRef.current = undefined;
      requestAnimationFrame(restore);
    }
  }, [preview, expanded, collapsed]);
  useEffect(() => {
    if (bulkGenerationRef.current === bulkCollapse.generation) return;
    bulkGenerationRef.current = bulkCollapse.generation;
    pendingRestoreRef.current = preserveScrollAnchor(320);
    setCollapsed(bulkCollapse.collapsed);
  }, [bulkCollapse.collapsed, bulkCollapse.generation, preserveScrollAnchor]);
  const approval = async (approve: boolean) => {
    if (!media || !key || approving || (approve && !canApprove)) return;
    const scope = recoveryScope();
    if (!approve && !await confirmAction({ title: tr('Revoke temporary file access?'),
      description: `${reference.path}\n${tr('Only this file in the current session. Access expires in one hour or on restart.')}`,
      confirmLabel: tr('Revoke access') })) return;
    if (scope !== recoveryScope()) return;
    pendingRestoreRef.current = preserveScrollAnchor(650);
    setApproving(true); setApprovalError('');
    try {
      await sourcePreviewApproval(media.url, approve);
      if (scope === recoveryScope()) await sourcePreviewCache.load(key, signal => sourcePreviewUrl(media.url, signal), true);
    } catch (error) { setApprovalError(error instanceof Error ? error.message : tr('Source approval was not confirmed.')); }
    finally {
      setApproving(false);
      const restore = pendingRestoreRef.current;
      if (restore) {
        pendingRestoreRef.current = undefined;
        requestAnimationFrame(restore);
      }
    }
  };
  useEffect(() => {
    if (root.current) return observeOnceVisible(root.current, () => setVisible(true));
  }, []);
  useEffect(() => {
    setCompactCode(false);
    if (root.current && !isMarkdownFile(reference.path) && !retainDetails) return observePreviewRetention(root.current, setCompactCode);
  }, [reference.path, retainDetails]);
  useEffect(() => {
    setCopied(''); setExpanded(false); setDetails(false);
    if (visible && !collapsed && key && media) void sourcePreviewCache.load(key, signal => sourcePreviewUrl(media.url, signal));
    // Shared requests survive an individual card unmount; the API deadline and
    // access invalidation still abort them. Other cards may be awaiting the same read.
  }, [visible, collapsed, key, media?.url, entry === undefined]);
  const lines = preview?.text.split('\n') ?? [];
  const first = preview ? Math.max(0, reference.line - preview.startLine - 3) : 0;
  const shown = expanded ? lines : lines.slice(first, first + 7);
  const raw = preview ? <span className="source-inline-code" tabIndex={0} aria-label={tr("Source code")} data-source-rendering={compactCode ? 'compact' : 'full'}><code className={compactCode ? 'source-inline-plain' : undefined}>{compactCode ? shown.map(line => line || ' ').join('\n') : shown.map((line, i) => {
    const number = preview.startLine + (expanded ? 0 : first) + i;
    return <span className={`source-inline-line${number === reference.line ? ' source-inline-target' : ''}`} data-source-target={number === reference.line || undefined} key={number}>
      <span className="source-inline-number" aria-hidden="true">{number}</span>{line || ' '}
    </span>;
  })}</code></span> : null;
  // Unavailable or still-loading local references render as compact inline chips so
  // streaming prose never flashes tall preview cards that abruptly collapse on 403/404.
  // Only expand into the full .source-inline-card once preview content is confirmed.
  if (error || !preview) {
    const showInlineApproval = Boolean(error && canApprove && !deferApproval);
    const expandedCard = Boolean(error && (details || showInlineApproval || approvalError));
    const statusLabel = error
      ? tr(canApprove ? 'Preview permission required' : 'Preview unavailable')
      : tr(visible && key ? 'Loading source…' : 'Source preview');
    return <span
      ref={root}
      className={`source-reference-unavailable${expandedCard ? ' is-expanded' : ''}${error && canApprove ? ' is-approvable' : ''}`}
      role="region"
      aria-label={tr('File reference {path}:{line}', reference)}
    >
      <span className="source-reference-summary">
        <button
          type="button"
          className="source-reference-toggle"
          aria-expanded={details}
          aria-label={tr(details ? 'Hide details' : 'Details')}
          title={`${reference.path}:${reference.line} — ${statusLabel}`}
          onClick={() => setDetails(value => !value)}
        >
          <span className="source-reference-dot" aria-hidden="true" />
          <span className="source-reference-label">{children}</span>
          <span className="source-reference-chevron" aria-hidden="true">{details ? '▴' : '▾'}</span>
        </button>
        <span className={expandedCard ? 'source-reference-status' : 'sr-only'} role="status">{statusLabel}</span>
        {showInlineApproval ? (
          <button
            type="button"
            className="source-reference-approve"
            disabled={approving || entry?.loading}
            onClick={() => void approval(true)}
          >
            {tr(approving ? 'Allowing preview…' : 'Allow preview')}
          </button>
        ) : null}
      </span>
      {showInlineApproval ? <span className="source-reference-grant-note">{tr('Read-only access to this file for up to one hour.')}</span> : null}
      {details ? <span className="source-reference-details">
        <span className="source-reference-file">{reference.path}:{reference.line}</span>
        {error ? (
          <span className="source-reference-message">{translate(error)} {!canApprove ? tr('For generated reports, ask for a download attachment instead of a local file link.') : tr('Read-only access to this file for up to one hour.')}</span>
        ) : (
          <span className="source-reference-message">{statusLabel}</span>
        )}
        <span className="source-reference-actions">
          {error && canApprove && deferApproval ? (
            <button
              type="button"
              className="source-reference-approve-inline"
              disabled={approving || entry?.loading}
              onClick={() => void approval(true)}
            >
              {tr(approving ? 'Allowing preview…' : 'Allow preview')}
            </button>
          ) : null}
          <button type="button" onClick={() => copy(reference.path)}>{tr(copied || 'Copy path')}</button>
          {media && key && !canApprove ? <button type="button" disabled={approving || entry?.loading} onClick={() => {
            void sourcePreviewCache.load(key, signal => sourcePreviewUrl(media.url, signal), true);
          }}>{tr("Retry")}</button> : null}
        </span>
      </span> : null}
      {approvalError ? <span className="source-reference-alert" role="alert">{translate(approvalError)}</span> : null}
    </span>;
  }
  return <span ref={root} className="source-inline-card" role="region" aria-label={tr('Source preview {path}:{line}', reference)}>
    <span className="source-inline-header">
      <span className="source-inline-icon" aria-hidden="true">&lt;/&gt;</span>
      <span className="source-inline-name" title={reference.path}>{reference.path.split(/[\\/]/).at(-1)}<span className="source-inline-location">:{reference.line}</span></span>
      <span className="source-inline-readonly">{tr("READ ONLY")}</span>
      <button type="button" className="source-preview-toggle" aria-expanded={!collapsed} onClick={() => { pendingRestoreRef.current = preserveScrollAnchor(320); setCollapsed(value => !value); }}>{collapsed ? tr("Show preview") : tr("Hide preview")}</button>
    </span>
    {!collapsed ? <>
    <span className="source-inline-path" title={reference.path}>{reference.path}</span>
    {!preview ? <span className="source-inline-notice" role="status">{tr(visible ? 'Loading source…' : 'Source preview')}<span className="source-inline-skeleton" aria-hidden="true" /></span>
      : isMarkdownFile(reference.path) ? <><MarkdownFile key={key} text={preview.text} limited={!expanded} />{preview.startLine > 1 || lines.length < preview.totalLines ? <span className="source-inline-notice">{tr('Document excerpt · lines {start}–{end} of {total}', { start: preview.startLine, end: preview.startLine + lines.length - 1, total: preview.totalLines })}</span> : null}</> : raw}
    <span className="source-inline-footer">
      <span title={preview && !preview.temporaryApproval ? tr('Preview cached in this tab for up to 5 minutes; refresh to read the current Connector file') : undefined}>{children}{preview ? ` · ${tr(preview.temporaryApproval ? 'Temporary file access' : 'cached preview')}` : ''}</span>
      <span className="source-inline-actions">
        {preview?.temporaryApproval && canMutateApproval ? <button type="button" disabled={approving} onClick={() => void approval(false)}>{tr('Revoke access')}</button> : null}
        {preview ? <><button type="button" aria-expanded={expanded} onClick={() => { pendingRestoreRef.current = preserveScrollAnchor(320); setExpanded(value => !value); }}>{tr(expanded ? 'Collapse' : 'Expand')}</button>
          <button type="button" onClick={() => copy(preview.text)}>{tr(copied || 'Copy')}</button></> : null}
        {media && key ? <button type="button" disabled={entry?.loading} onClick={() => {
          void sourcePreviewCache.load(key, signal => sourcePreviewUrl(media.url, signal), true);
        }}>{tr(entry?.loading ? 'Refreshing…' : 'Refresh source')}</button> : null}
      </span>
    </span>
    {approvalError ? <span role="alert">{translate(approvalError)}</span> : null}
    </> : null}
  </span>;
}
