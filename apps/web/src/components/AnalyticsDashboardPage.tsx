import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  ChevronRight,
  Cpu,
  HardDrive,
  LayoutDashboard,
  MessageSquare,
  Radio,
  Server,
  Sparkles,
  TrendingUp,
  Wifi,
} from 'lucide-react';
import {
  AGENTOPSDECK_BUILD,
  AGENTOPSDECK_VERSION,
  type AgentSummary,
  type GatewayHealth,
  type SessionSummary,
} from '@agentopsdeck/shared';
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

type ActivityMetric = 'sessions' | 'messages' | 'tokens';
type RecentStatusFilter = 'all' | 'running' | 'idle' | 'failed';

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

function PanelHeader({
  icon,
  iconTone = 'bg-blue-600/12 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300',
  title,
  subtitle,
  action,
}: {
  icon: React.ReactNode;
  iconTone?: string;
  title: string;
  subtitle?: string | undefined;
  action?: React.ReactNode | undefined;
}) {
  return (
    <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/70 pb-3 dark:border-slate-700/70">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className={cn('grid h-7 w-7 shrink-0 place-items-center rounded-lg', iconTone)} aria-hidden="true">
          {icon}
        </span>
        <div className="min-w-0">
          <h3 className="truncate text-sm font-black tracking-[-0.02em] text-slate-900 dark:text-slate-100">
            {title}
          </h3>
          {subtitle ? (
            <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
              {subtitle}
            </p>
          ) : null}
        </div>
      </div>
      {action ? <div className="flex shrink-0 flex-wrap items-center gap-1.5">{action}</div> : null}
    </div>
  );
}

function ActivityLineChart({
  points,
  metric,
  emptyLabel,
}: {
  points: ActivityPoint[];
  metric: ActivityMetric;
  emptyLabel: string;
}) {
  const { t } = useI18n();
  const width = 560;
  const height = 204;
  const padLeft = 42;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 28;
  const chartW = width - padLeft - padRight;
  const chartH = height - padTop - padBottom;

  const maxSessions = Math.max(1, ...points.map(point => point.sessions));
  const maxMessages = Math.max(1, ...points.map(point => point.messages));
  const maxTokens = Math.max(1, ...points.map(point => point.tokens));
  const hasData = points.some(point => point.sessions > 0 || point.messages > 0 || point.tokens > 0);

  const primaryMax = metric === 'sessions' ? maxSessions : metric === 'messages' ? maxMessages : maxTokens;
  const primaryValues = points.map(point => (metric === 'sessions' ? point.sessions : metric === 'messages' ? point.messages : point.tokens));
  const primaryPeak = Math.max(0, ...primaryValues);
  const primaryTotal = primaryValues.reduce((sum, val) => sum + val, 0);

  const primaryStroke = metric === 'sessions' ? '#2563eb' : metric === 'messages' ? '#0891b2' : '#7c3aed';
  const primaryGradId = metric === 'sessions' ? 'aodDashSessionGrad' : metric === 'messages' ? 'aodDashMessageGrad' : 'aodDashTokenGrad';

  const stepX = points.length > 1 ? chartW / (points.length - 1) : chartW;
  const primaryCoords = points.map((point, index) => {
    const value = primaryValues[index] ?? 0;
    return {
      x: padLeft + index * stepX,
      y: padTop + chartH - (value / primaryMax) * chartH,
      value,
      label: point.label,
      sessions: point.sessions,
      messages: point.messages,
      tokens: point.tokens,
    };
  });
  const messageOverlayCoords = points.map((point, index) => ({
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
      <div className="aod-chart-empty flex h-[204px] items-center justify-center rounded-xl border border-dashed border-slate-200/80 bg-slate-50/50 text-xs font-medium text-slate-400 dark:border-slate-700/70 dark:bg-slate-900/40 dark:text-slate-500">
        {emptyLabel}
      </div>
    );
  }

  return (
    <div className="aod-line-chart-wrap w-full overflow-hidden">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-[204px] w-full select-none text-slate-400 dark:text-slate-500"
        role="img"
        aria-label={t('Session and message activity trend')}
      >
        <defs>
          <linearGradient id="aodDashSessionGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#2563eb" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#2563eb" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id="aodDashMessageGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#0891b2" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#0891b2" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id="aodDashTokenGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#7c3aed" stopOpacity="0.26" />
            <stop offset="100%" stopColor="#7c3aed" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {[0, 0.25, 0.5, 0.75, 1].map(ratio => {
          const y = padTop + chartH * (1 - ratio);
          const tickVal = Math.round(primaryMax * ratio);
          return (
            <g key={ratio}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="currentColor"
                strokeOpacity="0.18"
                strokeDasharray={ratio === 0 ? undefined : '3 4'}
              />
              <text
                x={padLeft - 8}
                y={y + 3}
                textAnchor="end"
                className="fill-slate-400 text-[10px] font-semibold dark:fill-slate-500"
              >
                {metric === 'sessions' ? tickVal : formatCompactNumber(tickVal)}
              </text>
            </g>
          );
        })}

        {metric === 'sessions' ? (
          <>
            <path d={areaPath(messageOverlayCoords)} fill="url(#aodDashMessageGrad)" />
            <path
              d={linePath(messageOverlayCoords)}
              fill="none"
              stroke="#0891b2"
              strokeWidth="1.8"
              strokeDasharray="4 3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        ) : null}

        <path d={areaPath(primaryCoords)} fill={`url(#${primaryGradId})`} />
        <path
          d={linePath(primaryCoords)}
          fill="none"
          stroke={primaryStroke}
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />

        {primaryCoords.map((pt, idx) => (
          <g key={idx}>
            <circle
              cx={pt.x}
              cy={pt.y}
              r="3.2"
              fill={primaryStroke}
              className="stroke-white dark:stroke-slate-900"
              strokeWidth="1.5"
            >
              <title>
                {`${pt.label}: ${pt.sessions} ${t('sessions')}, ${pt.messages} ${t('messages')}, ${formatCompactNumber(pt.tokens)} ${t('Tokens')}`}
              </title>
            </circle>
            {idx % 2 === 0 || idx === primaryCoords.length - 1 ? (
              <text
                x={pt.x}
                y={height - 8}
                textAnchor="middle"
                className="fill-slate-400 text-[10px] font-semibold dark:fill-slate-500"
              >
                {pt.label}
              </text>
            ) : null}
          </g>
        ))}
      </svg>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/60 pt-2 text-[11px] font-semibold text-slate-500 dark:border-slate-700/60 dark:text-slate-400">
        <div className="flex flex-wrap items-center gap-3 tabular-nums">
          <span>
            {t('Peak')}:{' '}
            <strong className="text-slate-800 dark:text-slate-100">
              {metric === 'sessions' ? formatNumber(primaryPeak) : formatCompactNumber(primaryPeak)}
            </strong>
          </span>
          <span>
            {t('Total (24h)')}:{' '}
            <strong className="text-slate-800 dark:text-slate-100">
              {metric === 'sessions' ? formatNumber(primaryTotal) : formatCompactNumber(primaryTotal)}
            </strong>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {metric === 'sessions' ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-blue-600" />
                {t('Active sessions')}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-cyan-600" />
                {t('Messages (scaled)')}
              </span>
            </>
          ) : metric === 'messages' ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-cyan-600" />
              {t('Message volume (24h)')}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-violet-600" />
              {t('Token volume (24h)')}
            </span>
          )}
        </div>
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

function HorizontalBarChart({
  items,
  totalForShare,
  emptyLabel,
}: {
  items: BarDatum[];
  totalForShare?: number;
  emptyLabel: string;
}) {
  const maxVal = Math.max(1, ...items.map(item => item.value));
  const shareBase = totalForShare && totalForShare > 0
    ? totalForShare
    : items.reduce((sum, item) => sum + item.value, 0);

  if (!items.length) {
    return (
      <div className="aod-chart-empty flex h-[204px] items-center justify-center rounded-xl border border-dashed border-slate-200/80 bg-slate-50/50 text-xs font-medium text-slate-400 dark:border-slate-700/70 dark:bg-slate-900/40 dark:text-slate-500">
        {emptyLabel}
      </div>
    );
  }

  return (
    <div className="aod-bar-chart space-y-2.5" role="list">
      {items.map(item => {
        const pct = Math.max(4, Math.round((item.value / maxVal) * 100));
        const share = shareBase > 0 ? Math.round((item.value / shareBase) * 100) : 0;
        return (
          <div key={item.id} className="space-y-1" role="listitem">
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-bold text-slate-700 dark:text-slate-200">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: item.color }} aria-hidden="true" />
                <span className="truncate">{item.label}</span>
              </span>
              <span className="shrink-0 font-semibold tabular-nums text-slate-500 dark:text-slate-400">
                <strong className="text-slate-800 dark:text-slate-100">{formatNumber(item.value)}</strong>
                {share > 0 ? <span className="ml-1 text-[11px] opacity-75">{`(${share}%)`}</span> : null}
                {item.secondary ? <span className="ml-1.5 text-[11px] opacity-75">{item.secondary}</span> : null}
              </span>
            </div>
            <div className="aod-bar-track h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800/80">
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
    <div className="space-y-2.5">
      <div className="aod-bar-track flex h-2.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800/80">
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
          <div
            key={segment.key}
            className="aod-status-pill flex items-center justify-between rounded-xl border border-slate-200/70 bg-slate-50/75 px-2.5 py-2 text-xs dark:border-slate-700/70 dark:bg-slate-800/60"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-semibold text-slate-600 dark:text-slate-300">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: segment.color }} />
              <span className="truncate">{segment.label}</span>
            </span>
            <strong className="shrink-0 tabular-nums text-slate-900 dark:text-slate-100">{segment.count}</strong>
          </div>
        ))}
      </div>
    </div>
  );
}

function MetricRow({ label, value }: { label: TranslationKey; value: string }) {
  const { t } = useI18n();
  return (
    <div className="aod-metric-row flex items-center justify-between gap-3 rounded-xl border border-slate-200/60 bg-slate-50/85 px-3 py-2 dark:border-slate-700/60 dark:bg-slate-800/55">
      <dt className="text-xs font-semibold text-slate-500 dark:text-slate-400">{t(label)}</dt>
      <dd className="text-xs font-black tabular-nums text-slate-900 dark:text-slate-100">{value}</dd>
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
  const [activityMetric, setActivityMetric] = useState<ActivityMetric>('sessions');
  const [recentFilter, setRecentFilter] = useState<RecentStatusFilter>('all');

  const openManagement = (section?: 'nodes' | 'system') => {
    if (section) {
      writeHashRoute({ tab: 'gateway', section });
      return;
    }
    if (onOpenManagement) onOpenManagement();
    else writeHashRoute({ tab: 'gateway' });
  };

  const metrics = useMemo(() => dashboardMetrics(sessions, agents), [sessions, agents]);
  const allSessions = useMemo(
    () => sessions.groups.flatMap(group => group.sessions),
    [sessions.groups],
  );
  const sources = sessions.sourceStates ?? [];
  const connections = sessions.connections ?? [];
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

  const { modelBarData, distinctModelCount } = useMemo(() => {
    const counts = new Map<string, { sessions: number; tokens: number }>();
    for (const session of allSessions) {
      const model = displayModelName(session);
      const entry = counts.get(model) ?? { sessions: 0, tokens: 0 };
      entry.sessions += 1;
      entry.tokens += estimateSessionListTokens(session);
      counts.set(model, entry);
    }
    const items: BarDatum[] = [...counts.entries()]
      .sort((a, b) => b[1].sessions - a[1].sessions || b[1].tokens - a[1].tokens)
      .slice(0, 6)
      .map(([model, stats], idx) => ({
        id: model,
        label: model,
        value: stats.sessions,
        ...(stats.tokens > 0 ? { secondary: `${formatCompactNumber(stats.tokens)} tok` } : {}),
        color: BAR_PALETTE[(idx + 2) % BAR_PALETTE.length]!,
      }));
    return { modelBarData: items, distinctModelCount: counts.size };
  }, [allSessions]);

  const recentSorted = useMemo(
    () => [...allSessions].sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)),
    [allSessions],
  );

  const recent = useMemo(() => {
    const filtered = recentFilter === 'all'
      ? recentSorted
      : recentSorted.filter(session => {
          const st = effectiveSessionStatus(session);
          if (recentFilter === 'running') return st === 'running' || st === 'pending_subagent';
          if (recentFilter === 'failed') return st === 'failed';
          return st === 'idle';
        });
    return filtered.slice(0, 8);
  }, [recentSorted, recentFilter]);

  const coverage = (count: number) => tr('{count}/{total} sessions reporting', { count, total: metrics.sessions });
  const usage = (value: number, count: number) => (count ? formatNumber(value) : tr('Not reported'));
  const revisionShort = AGENTOPSDECK_BUILD.revision.slice(0, 7);
  const envCount = connections.length || sources.length;
  const envHealthPct = sources.length > 0 ? Math.round((readySources / sources.length) * 100) : null;

  const kpiCards: {
    id: string;
    label: string;
    value: string;
    hint: string;
    iconBg: string;
    tone: string;
    icon: React.ReactNode;
    barPct?: number | null;
    barColor?: string;
    onClick?: () => void;
  }[] = [
    {
      id: 'sessions',
      label: tr('Sessions'),
      value: formatNumber(metrics.sessions),
      hint: tr('{running} run · {failed} failed', { running: metrics.running, failed: metrics.failed }),
      iconBg: 'bg-blue-600/12 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300',
      tone: metrics.running > 0
        ? 'text-blue-600 dark:text-blue-400'
        : metrics.failed > 0
          ? 'text-red-600 dark:text-red-400'
          : 'text-slate-950 dark:text-slate-100',
      icon: <Activity size={17} />,
      barPct: metrics.sessions > 0 ? Math.round((metrics.running / metrics.sessions) * 100) : null,
      barColor: '#2563eb',
      onClick: () => writeHashRoute({ tab: 'sessions' }),
    },
    {
      id: 'messages',
      label: tr('Messages'),
      value: formatCompactNumber(metrics.messages),
      hint: tr('Visible session projection'),
      iconBg: 'bg-cyan-600/12 text-cyan-600 dark:bg-cyan-500/20 dark:text-cyan-300',
      tone: 'text-slate-950 dark:text-slate-100',
      icon: <MessageSquare size={17} />,
    },
    {
      id: 'tokens',
      label: tr('Projected Tokens'),
      value: metrics.projectedReported ? formatCompactNumber(metrics.contextTokens) : formatCompactNumber(metrics.estimatedTokens),
      hint: metrics.projectedReported ? coverage(metrics.projectedReported) : tr('Estimated from visible sessions'),
      iconBg: 'bg-violet-600/12 text-violet-600 dark:bg-violet-500/20 dark:text-violet-300',
      tone: 'text-slate-950 dark:text-slate-100',
      icon: <Sparkles size={17} />,
    },
    {
      id: 'environments',
      label: tr('Environments'),
      value: String(envCount),
      hint: sources.length
        ? tr('{ready} ready · {attention} need attention', { ready: readySources, attention: attentionSources })
        : tr('Health not yet reported'),
      iconBg: attentionSources > 0
        ? 'bg-amber-500/15 text-amber-600 dark:bg-amber-500/20 dark:text-amber-300'
        : 'bg-emerald-600/12 text-emerald-600 dark:bg-emerald-500/20 dark:text-emerald-300',
      tone: attentionSources > 0
        ? 'text-amber-600 dark:text-amber-400'
        : readySources > 0
          ? 'text-emerald-600 dark:text-emerald-400'
          : 'text-slate-950 dark:text-slate-100',
      icon: <Server size={17} />,
      barPct: envHealthPct,
      barColor: attentionSources > 0 ? '#f59e0b' : '#10b981',
      onClick: () => openManagement(),
    },
  ];

  const recentFilters: { id: RecentStatusFilter; label: string; count: number }[] = [
    { id: 'all', label: tr('All'), count: allSessions.length },
    { id: 'running', label: tr('Running'), count: statusCounts.running + statusCounts.pending },
    { id: 'idle', label: tr('Idle'), count: statusCounts.idle },
    { id: 'failed', label: tr('Failed'), count: statusCounts.failed },
  ];

  const activityTabs: { id: ActivityMetric; label: string }[] = [
    { id: 'sessions', label: tr('Sessions') },
    { id: 'messages', label: tr('Messages') },
    { id: 'tokens', label: tr('Tokens') },
  ];

  return (
    <div className="aod-dashboard-page flex min-h-0 w-full min-w-0 flex-col gap-3.5" aria-label={tr('Workspace dashboard')}>
      <header className="aod-cp-header aod-dashboard-hero shrink-0 rounded-2xl border px-4 py-3 shadow-xs sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-blue-600/12 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300">
              <LayoutDashboard size={17} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-black tracking-[-0.03em] text-slate-950 dark:text-slate-100 sm:text-lg">
                  {tr('Workspace overview')}
                </h2>
                <span className="rounded-lg bg-slate-100 px-2 py-0.5 font-mono text-[0.68rem] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  {`Hub v${AGENTOPSDECK_VERSION} · ${revisionShort}`}
                </span>
                {sources.length > 0 ? (
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[0.64rem] font-bold',
                      attentionSources > 0
                        ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/50 dark:text-amber-300'
                        : 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-950/50 dark:text-emerald-300',
                    )}
                  >
                    {attentionSources > 0 ? <AlertTriangle size={10} className="shrink-0" /> : <Wifi size={10} className="shrink-0" />}
                    <span>{`${readySources}/${sources.length}`}</span>
                  </span>
                ) : null}
                {metrics.running > 0 ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[0.64rem] font-bold text-blue-700 dark:border-blue-500/40 dark:bg-blue-950/50 dark:text-blue-300">
                    <span className="h-1.5 w-1.5 rounded-full bg-blue-500" aria-hidden="true" />
                    {tr('{running} running', { running: metrics.running })}
                  </span>
                ) : null}
              </div>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                {tr('Visible sessions and environment snapshots for this login. Missing usage is not zero; projected tokens are not billing data.')}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="secondary" size="sm" onClick={() => writeHashRoute({ tab: 'agents' })}>
              <Bot size={14} />
              {tr('Agents')}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => openManagement()}>
              <Server size={14} />
              {tr('Control Plane')}
            </Button>
            <Button size="sm" onClick={() => writeHashRoute({ tab: 'sessions' })}>
              {tr('Browse sessions')}
              <ArrowRight size={13} />
            </Button>
          </div>
        </div>
      </header>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {kpiCards.map(card => {
          const inner = (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[0.68rem] font-bold uppercase tracking-[0.14em] text-slate-500 dark:text-slate-400">
                    {card.label}
                  </p>
                  <strong className={cn('mt-1 block truncate text-2xl font-black tracking-[-0.04em] tabular-nums sm:text-[1.75rem]', card.tone)}>
                    {card.value}
                  </strong>
                </div>
                <span className={cn('grid h-9 w-9 shrink-0 place-items-center rounded-xl', card.iconBg)} aria-hidden="true">
                  {card.icon}
                </span>
              </div>
              <div className="mt-2.5 flex items-center justify-between gap-2">
                <p className="min-w-0 truncate text-xs font-medium text-slate-500 dark:text-slate-400">{card.hint}</p>
                {card.onClick ? (
                  <ChevronRight size={14} className="shrink-0 text-slate-400 transition group-hover:translate-x-0.5 group-hover:text-blue-600 dark:text-slate-500 dark:group-hover:text-blue-400" aria-hidden="true" />
                ) : null}
              </div>
              {card.barPct !== undefined && card.barPct !== null ? (
                <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800/80">
                  <div
                    className="h-full rounded-full transition-all duration-500"
                    style={{ width: `${Math.max(card.barPct > 0 ? 6 : 0, card.barPct)}%`, background: card.barColor }}
                  />
                </div>
              ) : null}
            </>
          );

          if (card.onClick) {
            return (
              <button
                key={card.id}
                type="button"
                onClick={card.onClick}
                className="aod-cp-surface aod-kpi-card group relative block w-full min-w-0 overflow-hidden rounded-2xl border p-4 text-left shadow-xs transition hover:border-blue-300/90 hover:shadow-sm dark:hover:border-blue-500/50"
              >
                {inner}
              </button>
            );
          }

          return (
            <Card
              key={card.id}
              className="aod-cp-surface aod-kpi-card relative min-w-0 overflow-hidden rounded-2xl border p-4 shadow-xs"
            >
              {inner}
            </Card>
          );
        })}
      </div>

      <div className="grid gap-3.5 xl:grid-cols-[1.35fr_1fr]">
        <Card className="aod-cp-surface aod-chart-card min-w-0 rounded-2xl border p-4 shadow-xs sm:p-5">
          <PanelHeader
            icon={<TrendingUp size={15} />}
            iconTone="bg-blue-600/12 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300"
            title={tr('Activity trend (24h)')}
            subtitle={tr('Active sessions and message volume across 2-hour buckets')}
            action={
              <div className="aod-cp-tabs inline-flex items-center gap-0.5 rounded-lg p-0.5" role="tablist" aria-label={tr('Activity trend (24h)')}>
                {activityTabs.map(tab => {
                  const active = activityMetric === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setActivityMetric(tab.id)}
                      className={cn(
                        'rounded-md px-2.5 py-1 text-[11px] font-bold transition',
                        active
                          ? 'bg-blue-600 text-white shadow-xs'
                          : 'text-slate-600 hover:bg-white/80 hover:text-blue-700 dark:text-slate-300 dark:hover:bg-slate-800/80 dark:hover:text-blue-300',
                      )}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            }
          />
          <ActivityLineChart
            points={activitySeries}
            metric={activityMetric}
            emptyLabel={tr('No visible sessions yet.')}
          />
        </Card>

        <Card className="aod-cp-surface aod-chart-card min-w-0 rounded-2xl border p-4 shadow-xs sm:p-5">
          <PanelHeader
            icon={<Bot size={15} />}
            iconTone="bg-indigo-600/12 text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-300"
            title={tr('Sessions by agent')}
            subtitle={tr('Workload distribution across active agents')}
            action={
              <button
                type="button"
                onClick={() => writeHashRoute({ tab: 'agents' })}
                className="inline-flex items-center gap-0.5 text-xs font-bold text-blue-600 transition hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
              >
                <span>{tr('Inspect agents')}</span>
                <ChevronRight size={13} aria-hidden="true" />
              </button>
            }
          />
          <HorizontalBarChart
            items={agentBarData}
            totalForShare={metrics.sessions}
            emptyLabel={tr('No agents reported yet.')}
          />
        </Card>
      </div>

      <div className="grid gap-3.5 xl:grid-cols-2">
        <Card className="aod-cp-surface aod-chart-card min-w-0 rounded-2xl border p-4 shadow-xs sm:p-5">
          <PanelHeader
            icon={<Cpu size={15} />}
            iconTone="bg-violet-600/12 text-violet-600 dark:bg-violet-500/20 dark:text-violet-300"
            title={tr('Model distribution')}
            subtitle={tr('Top models by visible session count')}
            action={
              distinctModelCount > 0 ? (
                <Badge variant="muted" className="px-2 py-0.5 text-[11px] font-bold">
                  {tr('{count} models', { count: distinctModelCount })}
                </Badge>
              ) : null
            }
          />
          <HorizontalBarChart
            items={modelBarData}
            totalForShare={metrics.sessions}
            emptyLabel={tr('No model data reported yet.')}
          />
        </Card>

        <Card className="aod-cp-surface aod-chart-card min-w-0 rounded-2xl border p-4 shadow-xs sm:p-5">
          <PanelHeader
            icon={<HardDrive size={15} />}
            iconTone="bg-emerald-600/12 text-emerald-600 dark:bg-emerald-500/20 dark:text-emerald-300"
            title={tr('Session health & usage')}
            subtitle={tr('Current execution states and reported token coverage')}
          />
          <StatusDistributionBar
            running={statusCounts.running}
            idle={statusCounts.idle}
            pending={statusCounts.pending}
            failed={statusCounts.failed}
          />
          <dl className="mt-3.5 grid gap-1.5 text-sm">
            <MetricRow label="Reported input tokens" value={usage(metrics.inputTokens, metrics.inputReported)} />
            <MetricRow label="Input coverage" value={coverage(metrics.inputReported)} />
            <MetricRow label="Reported output tokens" value={usage(metrics.outputTokens, metrics.outputReported)} />
            <MetricRow label="Output coverage" value={coverage(metrics.outputReported)} />
            <MetricRow label="Projected token total" value={usage(metrics.contextTokens, metrics.projectedReported)} />
          </dl>
        </Card>
      </div>

      <div className="grid gap-3.5 xl:grid-cols-[1.2fr_0.8fr]">
        <Card className="aod-cp-surface aod-chart-card min-w-0 rounded-2xl border p-4 shadow-xs sm:p-5">
          <PanelHeader
            icon={<Activity size={15} />}
            iconTone="bg-blue-600/12 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300"
            title={tr('Recent sessions')}
            action={
              <div className="flex flex-wrap items-center gap-2">
                {allSessions.length > 0 ? (
                  <div className="aod-cp-tabs inline-flex items-center gap-0.5 rounded-lg p-0.5">
                    {recentFilters
                      .filter(filter => filter.id === 'all' || filter.count > 0 || recentFilter === filter.id)
                      .map(filter => {
                        const active = recentFilter === filter.id;
                        return (
                          <button
                            key={filter.id}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setRecentFilter(filter.id)}
                            className={cn(
                              'rounded-md px-2 py-0.5 text-[11px] font-bold transition',
                              active
                                ? 'bg-blue-600 text-white shadow-xs'
                                : 'text-slate-600 hover:bg-white/80 hover:text-blue-700 dark:text-slate-300 dark:hover:bg-slate-800/80 dark:hover:text-blue-300',
                            )}
                          >
                            {filter.label}
                          </button>
                        );
                      })}
                  </div>
                ) : null}
                <button
                  type="button"
                  onClick={() => writeHashRoute({ tab: 'sessions' })}
                  className="inline-flex items-center gap-0.5 text-xs font-bold text-blue-600 transition hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
                >
                  <span>{tr('View all')}</span>
                  <ChevronRight size={13} aria-hidden="true" />
                </button>
              </div>
            }
          />
          <div className="space-y-2">
            {recent.map(session => {
              const status = effectiveSessionStatus(session);
              const sessionTokens = estimateSessionListTokens(session);
              return (
                <button
                  key={session.sessionKey}
                  type="button"
                  onClick={() => writeHashRoute({ sessionKey: session.sessionKey })}
                  className="aod-dashboard-session-row group flex w-full min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200/75 bg-white/80 px-3.5 py-2.5 text-left transition hover:border-blue-300 hover:bg-blue-50/60 dark:border-slate-700/70 dark:bg-slate-900/55 dark:hover:border-blue-500/50 dark:hover:bg-blue-950/35"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className={cn('h-2 w-2 shrink-0 rounded-full', statusDotClass(status))} aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="aod-dashboard-session-title truncate text-sm font-bold text-slate-900 dark:text-slate-100">
                        {displayTitle(session)}
                      </p>
                      <p className="truncate text-xs text-slate-500 dark:text-slate-400">
                        {session.agentId} · {displayModelName(session)}
                        {sessionTokens > 0 ? ` · ${formatCompactNumber(sessionTokens)} tok` : ''} · {formatAgo(session.lastActiveAt)}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Badge variant={statusBadgeVariant(status)} className="shrink-0">
                      {translate(sessionStatusLabel(status))}
                    </Badge>
                    <ChevronRight
                      size={14}
                      className="text-slate-400 opacity-60 transition group-hover:translate-x-0.5 group-hover:text-blue-600 group-hover:opacity-100 dark:text-slate-500 dark:group-hover:text-blue-400"
                      aria-hidden="true"
                    />
                  </div>
                </button>
              );
            })}
            {!allSessions.length ? (
              <p className="rounded-xl border border-dashed border-slate-200/80 bg-slate-50/50 px-4 py-6 text-center text-sm text-slate-500 dark:border-slate-700/70 dark:bg-slate-900/40 dark:text-slate-400">
                {tr('No visible sessions yet. Open Chats to start a new conversation.')}
              </p>
            ) : !recent.length ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-slate-200/80 bg-slate-50/50 px-3.5 py-3 text-xs text-slate-500 dark:border-slate-700/70 dark:bg-slate-900/40 dark:text-slate-400">
                <span>{tr('No sessions match this filter.')}</span>
                <button
                  type="button"
                  onClick={() => setRecentFilter('all')}
                  className="font-bold text-blue-600 hover:underline dark:text-blue-400"
                >
                  {tr('Show all')}
                </button>
              </div>
            ) : null}
          </div>
        </Card>

        <Card className="aod-cp-surface aod-chart-card min-w-0 rounded-2xl border p-4 shadow-xs sm:p-5">
          <PanelHeader
            icon={<Server size={15} />}
            iconTone={attentionSources > 0
              ? 'bg-amber-500/15 text-amber-600 dark:bg-amber-500/20 dark:text-amber-300'
              : 'bg-emerald-600/12 text-emerald-600 dark:bg-emerald-500/20 dark:text-emerald-300'}
            title={tr('Environments')}
            subtitle={sources.length
              ? tr('{ready} ready · {attention} need attention', { ready: readySources, attention: attentionSources })
              : undefined}
            action={
              <button
                type="button"
                onClick={() => openManagement()}
                className="inline-flex items-center gap-0.5 text-xs font-bold text-blue-600 transition hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
              >
                <span>{tr('Manage')}</span>
                <ChevronRight size={13} aria-hidden="true" />
              </button>
            }
          />
          <div className="space-y-2">
            {connections.map(connection => {
              const source = sources.find(item => item.connectionId === connection.id);
              const isReady = source?.state === 'ready';
              const isProblem = source !== undefined && !isReady;
              return (
                <div
                  key={connection.id}
                  className={cn(
                    'aod-dashboard-env-row min-w-0 rounded-xl border p-3 transition',
                    isProblem
                      ? 'border-amber-200/90 bg-amber-50/45 dark:border-amber-500/35 dark:bg-amber-950/25'
                      : 'border-slate-200/75 bg-white/80 dark:border-slate-700/70 dark:bg-slate-900/55',
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn(
                          'grid h-6 w-6 shrink-0 place-items-center rounded-lg',
                          isReady
                            ? 'bg-emerald-500/12 text-emerald-600 dark:bg-emerald-500/20 dark:text-emerald-300'
                            : isProblem
                              ? 'bg-amber-500/15 text-amber-600 dark:bg-amber-500/20 dark:text-amber-300'
                              : 'bg-slate-200/70 text-slate-500 dark:bg-slate-800 dark:text-slate-400',
                        )}
                        aria-hidden="true"
                      >
                        {isReady ? <Wifi size={12} /> : isProblem ? <AlertTriangle size={12} /> : <Server size={12} />}
                      </span>
                      <strong className="break-words text-sm text-slate-900 dark:text-slate-100">
                        {connection.environmentLabel ?? connection.label}
                      </strong>
                    </div>
                    <Badge variant={isReady ? 'running' : 'muted'}>
                      {translate(source?.state ?? 'Not reported')}
                    </Badge>
                  </div>
                  <p className="mt-1.5 break-all font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {connection.kind} · {connection.id}
                  </p>
                </div>
              );
            })}
            {!connections.length ? (
              <p className="rounded-xl border border-dashed border-slate-200/80 bg-slate-50/50 px-4 py-6 text-center text-sm text-slate-500 dark:border-slate-700/70 dark:bg-slate-900/40 dark:text-slate-400">
                {tr('No environments in this view.')}
              </p>
            ) : null}
          </div>
          {gateway?.enabled === true ? (
            <div className="aod-dashboard-gateway-note mt-3 rounded-xl border border-slate-200/75 bg-slate-50/85 p-3 text-xs text-slate-600 dark:border-slate-700/70 dark:bg-slate-800/60 dark:text-slate-300">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-100">
                  <Radio size={13} className="text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  <strong>
                    {tr('OpenClaw Gateway: {status}.', { status: translate(gateway.status) })}
                  </strong>
                </span>
                <button
                  type="button"
                  onClick={() => openManagement('system')}
                  className="text-[11px] font-bold text-blue-600 hover:underline dark:text-blue-400"
                >
                  {tr('Open in Hub & System')}
                </button>
              </div>
              {(gateway.error ?? gateway.note) ? (
                <p className="mt-1 leading-relaxed text-slate-500 dark:text-slate-400">
                  {gateway.error ?? gateway.note}
                </p>
              ) : null}
            </div>
          ) : null}
        </Card>
      </div>
    </div>
  );
}
