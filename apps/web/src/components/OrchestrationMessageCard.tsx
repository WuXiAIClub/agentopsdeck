import React, { useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  AlertCircle,
  Send,
  Users,
  Inbox,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { useI18n } from '../lib/i18n';
import type { TranslationKey } from '../lib/translations';
import { cn } from '../lib/cn';
import type {
  ParsedOrchestrationDirective,
  ParsedOrchestrationEnvelope,
  ParsedOrchestrationReportItem,
} from '../lib/orchestration-message-format';

function statusTone(status: string | undefined): 'completed' | 'failed' | 'running' | 'neutral' {
  const normalized = (status ?? '').trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done' || normalized === 'ok' || normalized === 'success') {
    return 'completed';
  }
  if (normalized === 'failed' || normalized === 'error' || normalized === 'blocked' || normalized === 'cancelled') {
    return 'failed';
  }
  if (normalized === 'running' || normalized === 'dispatched' || normalized === 'in_progress' || normalized === 'queued') {
    return 'running';
  }
  return 'neutral';
}

function statusLabel(status: string | undefined, t: (key: TranslationKey) => string): string {
  const normalized = (status ?? '').trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return t('Completed');
  if (normalized === 'failed' || normalized === 'error') return t('Failed');
  if (normalized === 'blocked') return t('Blocked');
  if (normalized === 'cancelled') return t('Cancelled');
  if (normalized === 'running' || normalized === 'in_progress') return t('Running');
  if (normalized === 'dispatched') return t('Dispatched');
  return status || t('Reported');
}

function priorityLabel(priority: string | undefined, t: (key: TranslationKey) => string): string | undefined {
  const normalized = (priority ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'normal') return undefined;
  if (normalized === 'high' || normalized === 'urgent') return t('High priority');
  if (normalized === 'low') return t('Low priority');
  return priority;
}

function StatusBadge({ status }: { status: string | undefined }) {
  const { t } = useI18n();
  const tone = statusTone(status);
  return (
    <span className={cn('aod-orch-chip-status', `is-${tone}`)}>
      {tone === 'completed' ? (
        <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
      ) : tone === 'failed' ? (
        <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
      ) : (
        <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
      )}
      <span>{statusLabel(status, t)}</span>
    </span>
  );
}

function WorkerReportItemDetail({ item }: { item: ParsedOrchestrationReportItem }) {
  const { t } = useI18n();
  return (
    <div className="aod-orch-detail-item">
      <div className="aod-orch-detail-item-head">
        <span className="aod-orch-detail-item-title">{item.title}</span>
        {item.worker ? <span className="aod-orch-detail-meta-pill">{item.worker}</span> : null}
        <StatusBadge status={item.status} />
      </div>
      {item.summary ? (
        <div className="aod-orch-detail-section">
          <div className="aod-orch-detail-label">{t('Summary')}</div>
          <p className="aod-orch-detail-body">{item.summary}</p>
        </div>
      ) : null}
      {item.error ? (
        <div className="aod-orch-detail-section is-error">
          <div className="aod-orch-detail-label">{t('Error')}</div>
          <p className="aod-orch-detail-body">{item.error}</p>
        </div>
      ) : null}
      {item.taskId ? (
        <div className="aod-orch-detail-kv">
          <span>{t('Task ID')}</span>
          <code>{item.taskId}</code>
        </div>
      ) : null}
    </div>
  );
}

export function OrchestrationEnvelopeCard({
  envelope,
  tone = 'default',
}: {
  envelope: ParsedOrchestrationEnvelope;
  tone?: 'default' | 'user';
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [showRaw, setShowRaw] = useState(false);

  const isUser = tone === 'user';

  if (envelope.kind === 'worker-report') {
    const reports = envelope.reports ?? [];
    const first = reports[0];
    const badgeLabel = envelope.isBatch
      ? `${t('Worker report')} · ${reports.length}`
      : t('Worker report');
    const primaryTitle = reports.length === 1
      ? (first?.title || envelope.groupName || t('Worker report'))
      : (envelope.groupName || `${reports.length} ${t('tasks')}`);
    const workerTag = reports.length === 1
      ? first?.worker?.replace(/\s*\(worker\)\s*$/i, '')
      : reports.map(r => r.worker?.replace(/\s*\(worker\)\s*$/i, '')).filter(Boolean).slice(0, 2).join(', ');
    const previewText = reports.length === 1
      ? (first?.summary || first?.error || '')
      : reports.map(r => `${r.worker?.replace(/\s*\(worker\)\s*$/i, '') || r.title}: ${r.summary || r.status || ''}`).join(' · ');

    return (
      <div
        className={cn('aod-orch-card', 'is-report', isUser && 'is-on-user', expanded && 'is-expanded')}
        data-aod-orchestration-card="worker-report"
      >
        <button
          type="button"
          className="aod-orch-card-header"
          aria-expanded={expanded}
          onClick={() => setExpanded(prev => !prev)}
        >
          <span className="aod-orch-card-icon is-report" aria-hidden="true">
            <Inbox className="h-3.5 w-3.5" />
          </span>
          <span className="aod-orch-card-kind">{badgeLabel}</span>
          {workerTag ? <span className="aod-orch-card-actor">{workerTag}</span> : null}
          <span className="aod-orch-card-title">{primaryTitle}</span>
          {reports.length === 1 ? <StatusBadge status={first?.status} /> : null}
          <span className="aod-orch-card-toggle" aria-hidden="true">
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </span>
        </button>
        {!expanded && previewText ? (
          <div className="aod-orch-card-preview" onClick={() => setExpanded(true)}>
            {previewText}
          </div>
        ) : null}
        {expanded ? (
          <div className="aod-orch-card-detail">
            {envelope.groupName ? (
              <div className="aod-orch-detail-kv">
                <span>{t('Orchestration group')}</span>
                <strong>{envelope.groupName}</strong>
              </div>
            ) : null}
            <div className="aod-orch-detail-list">
              {reports.map((item, idx) => (
                <WorkerReportItemDetail key={item.taskId ?? `${item.title}:${idx}`} item={item} />
              ))}
            </div>
            <div className="aod-orch-detail-footer">
              <button
                type="button"
                className="aod-orch-raw-toggle"
                onClick={() => setShowRaw(prev => !prev)}
              >
                {showRaw ? t('Hide raw payload') : t('Show raw payload')}
              </button>
            </div>
            {showRaw ? <pre className="aod-orch-raw-pre">{envelope.rawText}</pre> : null}
          </div>
        ) : null}
      </div>
    );
  }

  if (envelope.kind === 'task-dispatch') {
    const prio = priorityLabel(envelope.priority, t);
    return (
      <div
        className={cn('aod-orch-card', 'is-dispatch', isUser && 'is-on-user', expanded && 'is-expanded')}
        data-aod-orchestration-card="task-dispatch"
      >
        <button
          type="button"
          className="aod-orch-card-header"
          aria-expanded={expanded}
          onClick={() => setExpanded(prev => !prev)}
        >
          <span className="aod-orch-card-icon is-dispatch" aria-hidden="true">
            <Send className="h-3.5 w-3.5" />
          </span>
          <span className="aod-orch-card-kind">{t('Task dispatch')}</span>
          {envelope.from ? (
            <span className="aod-orch-card-actor">{envelope.from.replace(/\s*\(moderator\)\s*$/i, '')}</span>
          ) : null}
          <span className="aod-orch-card-title">{envelope.title || envelope.groupName || t('Task dispatch')}</span>
          {prio ? <span className="aod-orch-card-prio">{prio}</span> : null}
          <span className="aod-orch-card-toggle" aria-hidden="true">
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </span>
        </button>
        {!expanded && envelope.instructions ? (
          <div className="aod-orch-card-preview" onClick={() => setExpanded(true)}>
            {envelope.instructions}
          </div>
        ) : null}
        {expanded ? (
          <div className="aod-orch-card-detail">
            {envelope.instructions ? (
              <div className="aod-orch-detail-section">
                <div className="aod-orch-detail-label">{t('Task instructions')}</div>
                <p className="aod-orch-detail-body">{envelope.instructions}</p>
              </div>
            ) : null}
            <div className="aod-orch-detail-meta-grid">
              {envelope.groupName ? (
                <div className="aod-orch-detail-kv">
                  <span>{t('Orchestration group')}</span>
                  <strong>{envelope.groupName}</strong>
                </div>
              ) : null}
              {envelope.from ? (
                <div className="aod-orch-detail-kv">
                  <span>{t('From')}</span>
                  <strong>{envelope.from}</strong>
                </div>
              ) : null}
              {envelope.assignedRole ? (
                <div className="aod-orch-detail-kv">
                  <span>{t('Assigned role')}</span>
                  <strong>{envelope.assignedRole}</strong>
                </div>
              ) : null}
              {envelope.hop ? (
                <div className="aod-orch-detail-kv">
                  <span>{t('Hop')}</span>
                  <code>{envelope.hop}</code>
                </div>
              ) : null}
              {envelope.taskId ? (
                <div className="aod-orch-detail-kv">
                  <span>{t('Task ID')}</span>
                  <code>{envelope.taskId}</code>
                </div>
              ) : null}
            </div>
            {envelope.roleGuidance ? (
              <div className="aod-orch-detail-section">
                <div className="aod-orch-detail-label">{t('Role guidance')}</div>
                <p className="aod-orch-detail-body">{envelope.roleGuidance}</p>
              </div>
            ) : null}
            <div className="aod-orch-detail-footer">
              <button
                type="button"
                className="aod-orch-raw-toggle"
                onClick={() => setShowRaw(prev => !prev)}
              >
                {showRaw ? t('Hide raw payload') : t('Show raw payload')}
              </button>
            </div>
            {showRaw ? <pre className="aod-orch-raw-pre">{envelope.rawText}</pre> : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={cn('aod-orch-card', 'is-context', isUser && 'is-on-user', expanded && 'is-expanded')}
      data-aod-orchestration-card="role-context"
    >
      <button
        type="button"
        className="aod-orch-card-header"
        aria-expanded={expanded}
        onClick={() => setExpanded(prev => !prev)}
      >
        <span className="aod-orch-card-icon is-context" aria-hidden="true">
          <ShieldCheck className="h-3.5 w-3.5" />
        </span>
        <span className="aod-orch-card-kind">{t('Role context')}</span>
        {envelope.yourRole ? <span className="aod-orch-card-actor">{envelope.yourRole}</span> : null}
        <span className="aod-orch-card-title">{envelope.groupName || t('Orchestration group')}</span>
        {envelope.peers?.length ? (
          <span className="aod-orch-card-peers-badge">
            <Users className="h-3 w-3" aria-hidden="true" />
            <span>{envelope.peers.length}</span>
          </span>
        ) : null}
        <span className="aod-orch-card-toggle" aria-hidden="true">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {expanded ? (
        <div className="aod-orch-card-detail">
          {envelope.policy ? (
            <div className="aod-orch-detail-kv">
              <span>{t('Policy')}</span>
              <code>{envelope.policy}</code>
            </div>
          ) : null}
          {envelope.roleGuidance ? (
            <div className="aod-orch-detail-section">
              <div className="aod-orch-detail-label">{t('Role guidance')}</div>
              <p className="aod-orch-detail-body">{envelope.roleGuidance}</p>
            </div>
          ) : null}
          {envelope.peers?.length ? (
            <div className="aod-orch-detail-section">
              <div className="aod-orch-detail-label">{t('Active peers')}</div>
              <ul className="aod-orch-peer-list">
                {envelope.peers.map((peer, idx) => (
                  <li key={idx}>{peer}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="aod-orch-detail-footer">
            <button
              type="button"
              className="aod-orch-raw-toggle"
              onClick={() => setShowRaw(prev => !prev)}
            >
              {showRaw ? t('Hide raw payload') : t('Show raw payload')}
            </button>
          </div>
          {showRaw ? <pre className="aod-orch-raw-pre">{envelope.rawText}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}

export function OrchestrationDirectiveCard({
  directive,
  tone = 'default',
}: {
  directive: ParsedOrchestrationDirective;
  tone?: 'default' | 'user';
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const isUser = tone === 'user';

  if (directive.kind === 'dispatch') {
    const prio = priorityLabel(directive.priority, t);
    return (
      <div
        className={cn('aod-orch-card', 'is-dispatch', 'is-directive', isUser && 'is-on-user', expanded && 'is-expanded')}
        data-aod-orchestration-card="aod-dispatch"
      >
        <button
          type="button"
          className="aod-orch-card-header"
          aria-expanded={expanded}
          onClick={() => setExpanded(prev => !prev)}
        >
          <span className="aod-orch-card-icon is-dispatch" aria-hidden="true">
            <Send className="h-3.5 w-3.5" />
          </span>
          <span className="aod-orch-card-kind">{t('Dispatch')}</span>
          <span className="aod-orch-card-actor">→ {directive.to}</span>
          <span className="aod-orch-card-title">{directive.title}</span>
          {prio ? <span className="aod-orch-card-prio">{prio}</span> : null}
          <span className="aod-orch-card-toggle" aria-hidden="true">
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </span>
        </button>
        {expanded ? (
          <div className="aod-orch-card-detail">
            {directive.prompt ? (
              <div className="aod-orch-detail-section">
                <div className="aod-orch-detail-label">{t('Task instructions')}</div>
                <p className="aod-orch-detail-body">{directive.prompt}</p>
              </div>
            ) : null}
            <div className="aod-orch-detail-footer">
              <button
                type="button"
                className="aod-orch-raw-toggle"
                onClick={() => setShowRaw(prev => !prev)}
              >
                {showRaw ? t('Hide raw payload') : t('Show raw payload')}
              </button>
            </div>
            {showRaw ? <pre className="aod-orch-raw-pre">{directive.rawJson}</pre> : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={cn('aod-orch-card', 'is-report', 'is-directive', isUser && 'is-on-user', expanded && 'is-expanded')}
      data-aod-orchestration-card="aod-report"
    >
      <button
        type="button"
        className="aod-orch-card-header"
        aria-expanded={expanded}
        onClick={() => setExpanded(prev => !prev)}
      >
        <span className="aod-orch-card-icon is-report" aria-hidden="true">
          <Inbox className="h-3.5 w-3.5" />
        </span>
        <span className="aod-orch-card-kind">{t('Task report')}</span>
        <StatusBadge status={directive.status} />
        {directive.summary ? (
          <span className="aod-orch-card-title">{directive.summary}</span>
        ) : null}
        <span className="aod-orch-card-toggle" aria-hidden="true">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {expanded ? (
        <div className="aod-orch-card-detail">
          {directive.summary ? (
            <div className="aod-orch-detail-section">
              <div className="aod-orch-detail-label">{t('Summary')}</div>
              <p className="aod-orch-detail-body">{directive.summary}</p>
            </div>
          ) : null}
          {directive.taskId ? (
            <div className="aod-orch-detail-kv">
              <span>{t('Task ID')}</span>
              <code>{directive.taskId}</code>
            </div>
          ) : null}
          <div className="aod-orch-detail-footer">
            <button
              type="button"
              className="aod-orch-raw-toggle"
              onClick={() => setShowRaw(prev => !prev)}
            >
              {showRaw ? t('Hide raw payload') : t('Show raw payload')}
            </button>
          </div>
          {showRaw ? <pre className="aod-orch-raw-pre">{directive.rawJson}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}
