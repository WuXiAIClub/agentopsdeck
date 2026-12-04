import { useMemo } from 'react';
import {
  Activity,
  Bot,
  Cpu,
  MessageSquare,
  Server,
  Sparkles,
  TrendingUp,
} from 'lucide-react';
import type { AgentSummary, GatewayHealth, SessionSummary } from '@agentopsdeck/shared';
import type { HubSessionsState } from '../api';
import { translate, useI18n, type TranslationKey } from '../lib/i18n';
import {
  dashboardMetrics,
  displayModelName,
  displayTitle,
  effectiveSessionStatus,
  estimateMessageCount,
  estimateSessionListTokens,
  formatAgo,
  formatCompactNumber,
  formatNumber,
  sessionStatusLabel,
  writeHashRoute,
} from '../lib/session-utils';
import { cn } from '../lib/cn';
import { Card } from './ui/card';
import { Button } from './ui/button';
import { Badge } from './ui/badge';

const BAR_PALETTE = [
  '#2563eb',
  '#0891b2',
  '#4f46e5',
  '#059669',
  '#d97706',
  '#7c3aed',
  '#db2777',
  '#0284c7',
];

function statusDotClass(status: SessionSummary['status']) {
  if (status === 'running') return 'bg-blue-500';
  if (status === 'failed') return 'bg-red-500';
  if (status === 'pending_subagent') return 'bg-amber-500';
  return 'bg-emerald-500';
}

function statusBadgeVariant(status: SessionSummary['status']): 'running' | 'muted' | 'accent' | 'default' {
  if (status === 'running') return 'running';
  if (status === 'failed') return 'accent';
  return 'muted';
}

type ActivityPoint = {
  label: string;
  sessions: number;
  messages: number;
  tokens: number;
};

function buildActivitySeries(allSessions: SessionSummary[], nowMs: number): ActivityPoint[] {
  const bucketCount = 12;
  const bucketMs = 2 * 60 * 60 * 1000;
  const endAligned = Math.ceil(nowMs / bucketMs) * bucketMs;
  const startMs = endAligned - bucketCount * bucketMs;
  const buckets: ActivityPoint[] = Array.from({ length: bucketCount }, (_, index) => {
    const ts = startMs + index * bucketMs;
    const hour = new Date(ts).getHours();
    return {
      label: `${String(hour).padStart(2, '0')}:00`,
      sessions: 0,
      messages: 0,
      tokens: 0,
    };
  });

  let anyInWindow = false;
  for (const session of allSessions) {
    const ts = session.lastActiveAt ?? 0;
    if (ts >= startMs && ts <= endAligned) {
      const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((ts - startMs) / bucketMs)));
      buckets[idx]!.sessions += 1;
      buckets[idx]!.messages += estimateMessageCount(session);
      buckets[idx]!.tokens += estimateSessionListTokens(session);
      anyInWindow = true;
    }
  }

  if (!anyInWindow && allSessions.length > 0) {
    const sorted = [...allSessions].sort((a, b) => (a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0));
    sorted.forEach((session, idx) => {
      const bucketIdx = Math.min(bucketCount - 1, Math.floor((idx / Math.max(1, sorted.length)) * bucketCount));
      buckets[bucketIdx]!.sessions += 1;
      buckets[bucketIdx]!.messages += estimateMessageCount(session);
      buckets[bucketIdx]!.tokens += estimateSessionListTokens(session);
    });
  }

  return buckets;
}

function ActivityLineChart({ points, emptyLabel }: { points: ActivityPoint[]; emptyLabel: string }) {
  const { t } = useI18n();
  const width = 560;
  const height = 210;
  const padLeft = 36;
  const padRight = 18;
  const padTop = 18;
  const padBottom = 30;
  const chartW = width - padLeft - padRight;
  const chartH = height - padTop - padBottom;

  const maxSessions = Math.max(1, ...points.map(point => point.sessions));
  const maxMessages = Math.max(1, ...points.map(point => point.messages));
  const hasData = points.some(point => point.sessions > 0 || point.messages > 0);

  const stepX = points.length > 1 ? chartW / (points.length - 1) : chartW;
  const sessionCoords = points.map((point, index) => ({
    x: padLeft + index * stepX,
    y: padTop + chartH - (point.sessions / maxSessions) * chartH,
    value: point.sessions,
    label: point.label,
  }));
  const messageCoords = points.map((point, index) => ({
    x: padLeft + index * stepX,
    y: padTop + chartH - (point.messages / maxMessages) * chartH,
    value: point.messages,
    label: point.label,
  }));

  const linePath = (coords: { x: number; y: number }[]) =>
    coords.map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(' ');

  const areaPath = (coords: { x: number; y: number }[]) => {
    if (!coords.length) return '';
    const baseY = padTop + chartH;
    return `${linePath(coords)} L ${coords.at(-1)!.x.toFixed(1)} ${baseY} L ${coords[0]!.x.toFixed(1)} ${baseY} Z`;
  };

  if (!hasData) {
    return (
      <div className="aod-chart-empty flex h-[210px] items-center justify-center rounded-2xl border border-dashed border-slate-200/80 bg-slate-50/50 text-xs font-medium text-slate-400">
        {emptyLabel}
      </div>
    );
  }

  return (
    <div className="aod-line-chart-wrap w-full overflow-hidden">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-[210px] w-full select-none"
        role="img"
        aria-label={t('Session and message activity trend')}
      >
        <defs>
          <linearGradient id="aodSessionAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#2563eb" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#2563eb" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id="aodMessageAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#0891b2" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#0891b2" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {[0, 0.25, 0.5, 0.75, 1].map(ratio => {
          const y = padTop + chartH * (1 - ratio);
          const tickVal = Math.round(maxSessions * ratio);
          return (
            <g key={ratio}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="currentColor"
                strokeOpacity="0.1"
                strokeDasharray={ratio === 0 ? undefined : '3 4'}
              />
              <text
                x={padLeft - 8}
                y={y + 3}
                textAnchor="end"
                className="fill-slate-400 text-[10px] font-semibold"
              >
                {tickVal}
              </text>
            </g>
          );
        })}

        <path d={areaPath(messageCoords)} fill="url(#aodMessageAreaGrad)" />
        <path
          d={linePath(messageCoords)}
          fill="none"
          stroke="#0891b2"
          strokeWidth="2"
          strokeDasharray="4 3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />

        <path d={areaPath(sessionCoords)} fill="url(#aodSessionAreaGrad)" />
        <path
          d={linePath(sessionCoords)}
          fill="none"
          stroke="#2563eb"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />

        {sessionCoords.map((pt, idx) => (
          <g key={idx}>
            <circle cx={pt.x} cy={pt.y} r="3.2" fill="#2563eb" stroke="#ffffff" strokeWidth="1.5">
              <title>{`${pt.label}: ${pt.value} ${t('sessions')}, ${messageCoords[idx]?.value ?? 0} ${t('messages')}`}</title>
            </circle>
            {idx % 2 === 0 || idx === sessionCoords.length - 1 ? (
              <text
                x={pt.x}
                y={height - 8}
                textAnchor="middle"
                className="fill-slate-400 text-[10px] font-semibold"
              >
                {pt.label}
              </text>
            ) : null}
          </g>
        ))}
      </svg>
      <div className="mt-1 flex flex-wrap items-center justify-end gap-4 text-[11px] font-semibold text-slate-500">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-blue-600" />
          {t('Active sessions')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-cyan-600" />
          {t('Messages (scaled)')}
        </span>
      </div>
    </div>
  );
}

type BarDatum = {
  id: string;
  label: string;
  value: number;
  secondary?: string;
  color: string;
};

function HorizontalBarChart({ items, emptyLabel }: { items: BarDatum[]; emptyLabel: string }) {
  const maxVal = Math.max(1, ...items.map(item => item.value));
  if (!items.length) {
    return (
      <div className="aod-chart-empty flex h-[210px] items-center justify-center rounded-2xl border border-dashed border-slate-200/80 bg-slate-50/50 text-xs font-medium text-slate-400">
        {emptyLabel}
      </div>
    );
  }

  return (
    <div className="aod-bar-chart space-y-3" role="list">
      {items.map(item => {
        const pct = Math.max(4, Math.round((item.value / maxVal) * 100));
        return (
          <div key={item.id} className="space-y-1" role="listitem">
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <span className="truncate font-bold text-slate-700">{item.label}</span>
              <span className="shrink-0 font-semibold tabular-nums text-slate-500">
                {formatNumber(item.value)}
                {item.secondary ? <span className="ml-1.5 text-[11px] opacity-75">{item.secondary}</span> : null}
              </span>
            </div>
            <div className="aod-bar-track h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full rounded-full transition-all duration-500"
                style={{ width: `${pct}%`, background: item.color }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function StatusDistributionBar({
  running,
  idle,
  pending,
  failed,
}: {
  running: number;
  idle: number;
  pending: number;
  failed: number;
}) {
  const { t } = useI18n();
  const total = running + idle + pending + failed;
  const segments = [
    { key: 'running', label: t('Running'), count: running, color: '#2563eb' },
    { key: 'idle', label: t('Idle'), count: idle, color: '#10b981' },
    { key: 'pending', label: t('Pending'), count: pending, color: '#f59e0b' },
    { key: 'failed', label: t('Failed'), count: failed, color: '#ef4444' },
  ];

  return (
    <div className="space-y-3">
      <div className="aod-bar-track flex h-3 w-full overflow-hidden rounded-full bg-slate-100">
        {total > 0
          ? segments
              .filter(segment => segment.count > 0)
              .map(segment => (
                <div
                  key={segment.key}
                  style={{
                    width: `${(segment.count / total) * 100}%`,
                    background: segment.color,
                  }}
                  title={`${segment.label}: ${segment.count}`}
                />
              ))
          : null}
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {segments.map(segment => (
          <div key={segment.key} className="aod-status-pill flex items-center justify-between rounded-xl border border-slate-200/70 bg-white/75 px-3 py-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-600">
              <span className="h-2 w-2 rounded-full" style={{ background: segment.color }} />
              {segment.label}
            </span>
            <strong className="tabular-nums text-slate-900">{segment.count}</strong>
          </div>
        ))}
      </div>
    </div>
  );
}

function MetricRow({ label, value }: { label: TranslationKey; value: string }) {
  const { t } = useI18n();
  return (
    <div className="aod-metric-row flex items-center justify-between gap-3 rounded-xl bg-slate-50/90 px-3 py-2">
      <dt className="text-xs font-semibold text-slate-500">{t(label)}</dt>
      <dd className="text-xs font-black tabular-nums text-slate-900">{value}</dd>
    </div>
  );
}

export function AnalyticsDashboardPage({
  sessions,
  agents,
  gateway,
  onOpenManagement,
}: {
  sessions: HubSessionsState;
  agents: AgentSummary[];
  gateway: GatewayHealth | undefined;
  onOpenManagement?: () => void;
}) {
  const { t: tr } = useI18n();
  const metrics = useMemo(() => dashboardMetrics(sessions, agents), [sessions, agents]);
  const allSessions = useMemo(
    () => sessions.groups.flatMap(group => group.sessions),
    [sessions.groups],
  );
  const sources = sessions.sourceStates ?? [];
  const readySources = sources.filter(source => source.state === 'ready').length;
  const attentionSources = Math.max(0, sources.length - readySources);

  const statusCounts = useMemo(() => {
    let running = 0;
    let failed = 0;
    let pending = 0;
    let idle = 0;
    for (const session of allSessions) {
      const status = effectiveSessionStatus(session);
      if (status === 'running') running += 1;
      else if (status === 'failed') failed += 1;
      else if (status === 'pending_subagent') pending += 1;
      else idle += 1;
    }
    return { running, failed, pending, idle };
  }, [allSessions]);

  const activitySeries = useMemo(
    () => buildActivitySeries(allSessions, sessions.updatedAt || Date.now()),
    [allSessions, sessions.updatedAt],
  );

  const agentBarData = useMemo<BarDatum[]>(() => {
    const ids = [...new Set([...agents.map(agent => agent.id), ...sessions.groups.map(group => group.agentId)])];
    return ids
      .map((agentId, idx) => {
        const agentSessions = sessions.groups.filter(group => group.agentId === agentId).flatMap(group => group.sessions);
        const running = agentSessions.filter(session => effectiveSessionStatus(session) === 'running').length;
        const label = agents.find(agent => agent.id === agentId)?.label ?? agentId;
        return {
          id: agentId,
          label,
          value: agentSessions.length,
          ...(running > 0 ? { secondary: tr('{running} running', { running }) } : {}),
          color: BAR_PALETTE[idx % BAR_PALETTE.length]!,
        };
      })
      .filter(item => item.value > 0)
      .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label))
      .slice(0, 7);
  }, [agents, sessions.groups, tr]);

  const modelBarData = useMemo<BarDatum[]>(() => {
    const counts = new Map<string, { sessions: number; tokens: number }>();
    for (const session of allSessions) {
      const model = displayModelName(session);
      const entry = counts.get(model) ?? { sessions: 0, tokens: 0 };
      entry.sessions += 1;
      entry.tokens += estimateSessionListTokens(session);
      counts.set(model, entry);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1].sessions - a[1].sessions || b[1].tokens - a[1].tokens)
      .slice(0, 6)
      .map(([model, stats], idx) => ({
        id: model,
        label: model,
        value: stats.sessions,
        ...(stats.tokens > 0 ? { secondary: `${formatCompactNumber(stats.tokens)} tok` } : {}),
        color: BAR_PALETTE[(idx + 2) % BAR_PALETTE.length]!,
      }));
  }, [allSessions]);

  const recent = useMemo(
    () => [...allSessions].sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)).slice(0, 8),
    [allSessions],
  );

  const coverage = (count: number) => tr('{count}/{total} sessions reporting', { count, total: metrics.sessions });
  const usage = (value: number, count: number) => (count ? formatNumber(value) : tr('Not reported'));

  const kpiCards = [
    {
      label: tr('Sessions'),
      value: formatNumber(metrics.sessions),
      hint: tr('{running} run · {failed} failed', { running: metrics.running, failed: metrics.failed }),
      accent: 'from-blue-600 to-indigo-600',
      tone: metrics.running > 0 ? 'text-blue-600' : metrics.failed > 0 ? 'text-red-600' : 'text-slate-950',
      icon: <Activity size={18} />,
    },
    {
      label: tr('Messages'),
      value: formatCompactNumber(metrics.messages),
      hint: tr('Visible session projection'),
      accent: 'from-cyan-500 to-blue-600',
      tone: 'text-slate-950',
      icon: <MessageSquare size={18} />,
    },
    {
      label: tr('Projected Tokens'),
      value: metrics.projectedReported ? formatCompactNumber(metrics.contextTokens) : formatCompactNumber(metrics.estimatedTokens),
      hint: metrics.projectedReported ? coverage(metrics.projectedReported) : tr('Estimated from visible sessions'),
      accent: 'from-violet-600 to-purple-600',
      tone: 'text-slate-950',
      icon: <Sparkles size={18} />,
    },
    {
      label: tr('Environments'),
      value: String(sessions.connections?.length ?? sources.length),
      hint: sources.length
        ? tr('{ready} ready · {attention} need attention', { ready: readySources, attention: attentionSources })
        : tr('Health not yet reported'),
      accent: attentionSources > 0 ? 'from-amber-500 to-orange-600' : 'from-emerald-500 to-teal-600',
      tone: attentionSources > 0 ? 'text-amber-600' : readySources > 0 ? 'text-emerald-600' : 'text-slate-950',
      icon: <Server size={18} />,
    },
  ];

  return (
    <div className="aod-dashboard-page min-w-0 space-y-5" aria-label={tr('Workspace dashboard')}>
      <Card className="aod-dashboard-hero overflow-hidden border-white/80 bg-white/84 p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="inline-flex items-center gap-1.5 text-[0.68rem] font-black uppercase tracking-[0.18em] text-blue-600">
              <TrendingUp size={13} />
              {tr('AgentOpsDeck dashboard')}
            </p>
            <h2 className="mt-1 text-2xl font-black tracking-[-0.045em] text-slate-950 sm:text-3xl">
              {tr('Workspace overview')}
            </h2>
            <p className="mt-1.5 max-w-2xl text-xs font-medium leading-relaxed text-slate-500 sm:text-sm">
              {tr('Visible sessions and environment snapshots for this login. Missing usage is not zero; projected tokens are not billing data.')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => writeHashRoute({ tab: 'agents' })}>
              <Bot size={14} />
              {tr('Agents')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => (onOpenManagement ? onOpenManagement() : writeHashRoute({ tab: 'gateway' }))}
            >
              <Server size={14} />
              {tr('Management')}
            </Button>
            <Button size="sm" onClick={() => writeHashRoute({ tab: 'sessions' })}>
              {tr('Browse sessions')}
            </Button>
          </div>
        </div>
      </Card>

      <div className="grid gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        {kpiCards.map(card => (
          <Card
            key={card.label}
            className="aod-kpi-card group relative overflow-hidden border-white/80 bg-white/86 p-4 shadow-sm transition hover:-translate-y-0.5 hover:border-blue-200/80 hover:shadow-md"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[0.66rem] font-black uppercase tracking-[0.16em] text-slate-400">{card.label}</p>
                <strong className={cn('mt-1.5 block truncate text-3xl font-black tracking-[-0.045em] tabular-nums', card.tone)}>
                  {card.value}
                </strong>
              </div>
              <span className={cn('grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-gradient-to-br text-white shadow-sm', card.accent)}>
                {card.icon}
              </span>
            </div>
            <p className="mt-2 truncate text-xs font-medium text-slate-500">{card.hint}</p>
          </Card>
        ))}
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.35fr_1fr]">
        <Card className="aod-chart-card border-white/80 bg-white/86 p-4 shadow-sm sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">
                {tr('Activity trend (24h)')}
              </h3>
              <p className="mt-0.5 text-xs text-slate-400">
                {tr('Active sessions and message volume across 2-hour buckets')}
              </p>
            </div>
            <Badge variant="muted" className="px-2.5 py-0.5 text-[11px] font-bold">
              {metrics.agents} {tr('Agents')}
            </Badge>
          </div>
          <ActivityLineChart points={activitySeries} emptyLabel={tr('No visible sessions yet.')} />
        </Card>

        <Card className="aod-chart-card border-white/80 bg-white/86 p-4 shadow-sm sm:p-5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">
                {tr('Sessions by agent')}
              </h3>
              <p className="mt-0.5 text-xs text-slate-400">
                {tr('Workload distribution across active agents')}
              </p>
            </div>
            <button
              type="button"
              onClick={() => writeHashRoute({ tab: 'agents' })}
              className="text-xs font-bold text-blue-600 transition hover:text-blue-700"
            >
              {tr('Inspect agents')}
            </button>
          </div>
          <HorizontalBarChart items={agentBarData} emptyLabel={tr('No agents reported yet.')} />
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-[1fr_1fr]">
        <Card className="aod-chart-card border-white/80 bg-white/86 p-4 shadow-sm sm:p-5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">
                {tr('Model distribution')}
              </h3>
              <p className="mt-0.5 text-xs text-slate-400">
                {tr('Top models by visible session count')}
              </p>
            </div>
            <Cpu size={15} className="text-slate-400" />
          </div>
          <HorizontalBarChart items={modelBarData} emptyLabel={tr('No model data reported yet.')} />
        </Card>

        <Card className="aod-chart-card border-white/80 bg-white/86 p-4 shadow-sm sm:p-5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">
                {tr('Session health & usage')}
              </h3>
              <p className="mt-0.5 text-xs text-slate-400">
                {tr('Current execution states and reported token coverage')}
              </p>
            </div>
          </div>
          <StatusDistributionBar
            running={statusCounts.running}
            idle={statusCounts.idle}
            pending={statusCounts.pending}
            failed={statusCounts.failed}
          />
          <dl className="mt-4 grid gap-2 text-sm">
            <MetricRow label="Reported input tokens" value={usage(metrics.inputTokens, metrics.inputReported)} />
            <MetricRow label="Input coverage" value={coverage(metrics.inputReported)} />
            <MetricRow label="Reported output tokens" value={usage(metrics.outputTokens, metrics.outputReported)} />
            <MetricRow label="Output coverage" value={coverage(metrics.outputReported)} />
            <MetricRow label="Projected token total" value={usage(metrics.contextTokens, metrics.projectedReported)} />
          </dl>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.2fr_0.8fr]">
        <Card className="aod-chart-card border-white/80 bg-white/86 p-4 shadow-sm sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">{tr('Recent sessions')}</h3>
            <button
              type="button"
              onClick={() => writeHashRoute({ tab: 'sessions' })}
              className="text-xs font-bold text-blue-600 transition hover:text-blue-700"
            >
              {tr('View all')}
            </button>
          </div>
          <div className="mt-3 space-y-2">
            {recent.map(session => {
              const status = effectiveSessionStatus(session);
              return (
                <button
                  key={session.sessionKey}
                  type="button"
                  onClick={() => writeHashRoute({ sessionKey: session.sessionKey })}
                  className="aod-dashboard-session-row flex w-full min-w-0 items-center justify-between gap-3 rounded-2xl border border-slate-200/70 bg-white/85 px-3.5 py-2.5 text-left transition hover:border-blue-300 hover:bg-blue-50/60"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className={cn('h-2 w-2 shrink-0 rounded-full', statusDotClass(status))} aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold text-slate-900">{displayTitle(session)}</p>
                      <p className="truncate text-xs text-slate-500">
                        {session.agentId} · {displayModelName(session)} · {formatAgo(session.lastActiveAt)}
                      </p>
                    </div>
                  </div>
                  <Badge variant={statusBadgeVariant(status)} className="shrink-0">
                    {translate(sessionStatusLabel(status))}
                  </Badge>
                </button>
              );
            })}
            {!recent.length ? (
              <p className="text-sm text-slate-500">
                {tr('No visible sessions yet. Open Chats to start a new conversation.')}
              </p>
            ) : null}
          </div>
        </Card>

        <Card className="aod-chart-card border-white/80 bg-white/86 p-4 shadow-sm sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">{tr('Environments')}</h3>
            <button
              type="button"
              onClick={() => (onOpenManagement ? onOpenManagement() : writeHashRoute({ tab: 'gateway' }))}
              className="text-xs font-bold text-blue-600 transition hover:text-blue-700"
            >
              {tr('Manage')}
            </button>
          </div>
          <div className="mt-3 space-y-2">
            {(sessions.connections ?? []).map(connection => {
              const source = sources.find(item => item.connectionId === connection.id);
              return (
                <div
                  key={connection.id}
                  className="aod-dashboard-env-row min-w-0 rounded-2xl border border-slate-200/70 bg-white/85 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong className="break-words text-sm text-slate-900">
                      {connection.environmentLabel ?? connection.label}
                    </strong>
                    <Badge variant={source?.state === 'ready' ? 'running' : 'muted'}>
                      {translate(source?.state ?? 'Not reported')}
                    </Badge>
                  </div>
                  <p className="mt-1 break-all text-xs text-slate-500">
                    {connection.kind} · {connection.id}
                  </p>
                </div>
              );
            })}
            {!sessions.connections?.length ? (
              <p className="text-sm text-slate-500">{tr('No environments in this view.')}</p>
            ) : null}
          </div>
          {gateway?.enabled === true ? (
            <div className="mt-3 rounded-xl bg-slate-50 p-3 text-xs text-slate-600">
              <strong>
                {tr('OpenClaw Gateway: {status}.', { status: translate(gateway.status) })}
              </strong>{' '}
              {gateway.error ?? gateway.note ?? ''}
            </div>
          ) : null}
        </Card>
      </div>
    </div>
  );
}
