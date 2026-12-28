import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  HardDrive,
  Link2,
  Radio,
  Server,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { AGENTOPSDECK_BUILD, AGENTOPSDECK_VERSION, type GatewayHealth } from '@agentopsdeck/shared';
import type { HubConnection } from '../api';
import { useI18n } from '../lib/i18n';
import { cn } from '../lib/cn';
import {
  normalizeManagementSection,
  readHashRoute,
  writeHashRoute,
  type ManagementSection,
} from '../lib/session-utils';
import { Card } from './ui/card';
import { Badge } from './ui/badge';
import { ConnectionHealthPill, connectionHealthSummary } from './ConnectionHealth';

const LazyFileBrowser = lazy(() => import('./FileBrowser').then(module => ({ default: module.FileBrowser })));

const LazyGatewayStatus = lazy(() => import('./GatewayStatus').then(module => ({ default: module.GatewayStatus })));
const LazyAodSelfUpdatePanel = lazy(() => import('./AodSelfUpdatePanel'));
const LazyHubConnectionsPanel = lazy(() => import('./hub-connections').then(module => ({ default: module.HubConnectionsPanel })));
const LazyMountedSessionsGroup = lazy(() => import('./MountedSessionsGroup').then(module => ({ default: module.MountedSessionsGroup })));
const LazySystemMetricsPanel = lazy(() => import('./SystemMetricsPanel'));
const LazyUsageAggregationPanel = lazy(() => import('./UsageAggregationPanel'));

export type { ManagementSection };

export function AodManagementPage({
  initialSection = 'nodes',
  gateway,
  hubConnections,
  environmentHealth,
  recoveryScope,
  usersPanel,
}: {
  initialSection?: ManagementSection;
  gateway: GatewayHealth | undefined;
  hubConnections: HubConnection[];
  environmentHealth?: React.ReactNode;
  recoveryScope: string;
  usersPanel: React.ReactNode;
}) {
  const { t } = useI18n();
  const [section, setSectionState] = useState<ManagementSection>(() => {
    const route = readHashRoute();
    if (route.tab === 'gateway' && route.section) {
      return normalizeManagementSection(route.section);
    }
    return normalizeManagementSection(initialSection);
  });

  useEffect(() => {
    const route = readHashRoute();
    if (route.tab === 'gateway' && route.section) {
      setSectionState(normalizeManagementSection(route.section));
    } else {
      setSectionState(normalizeManagementSection(initialSection));
    }
  }, [initialSection]);

  useEffect(() => {
    const syncFromRoute = () => {
      const route = readHashRoute();
      if (route.tab === 'gateway') {
        setSectionState(normalizeManagementSection(route.section));
      } else if (route.tab === 'users') {
        setSectionState('access');
      }
    };
    window.addEventListener('hashchange', syncFromRoute);
    window.addEventListener('agentopsdeck:route-changed', syncFromRoute);
    return () => {
      window.removeEventListener('hashchange', syncFromRoute);
      window.removeEventListener('agentopsdeck:route-changed', syncFromRoute);
    };
  }, []);

  const selectSection = useCallback((next: ManagementSection) => {
    setSectionState(next);
    writeHashRoute({ tab: 'gateway', ...(next !== 'nodes' ? { section: next } : {}) });
  }, []);

  const openClawEnabled = gateway?.enabled === true;
  const federationEnabled = typeof document !== 'undefined'
    && !!document.querySelector('meta[name="aod-federation-import"][content="enabled"]');
  const summary = connectionHealthSummary(hubConnections);

  const sections: {
    id: ManagementSection;
    label: string;
    description: string;
    icon: React.ReactNode;
    badge?: string;
    badgeTone?: 'normal' | 'warn';
  }[] = [
    {
      id: 'nodes',
      label: t('Nodes & Runtimes'),
      description: t('Compute nodes, runtimes, health & updates'),
      icon: <Server size={15} />,
      ...(summary.total > 0 ? {
        badge: `${summary.enabled}/${summary.total}`,
        badgeTone: summary.degraded > 0 ? 'warn' : 'normal',
      } : {}),
    },
    {
      id: 'federation',
      label: t('Federation Mesh'),
      description: t('Paired Hubs, mTLS / HTTPS cards & shared sessions'),
      icon: <Link2 size={15} />,
      ...(federationEnabled ? { badge: t('On') } : {}),
    },
    {
      id: 'access',
      label: t('Access & Security'),
      description: t('Hub users, login keys, roles & node grants'),
      icon: <Users size={15} />,
    },
    {
      id: 'system',
      label: t('Hub & System'),
      description: t('Hub version, host metrics, usage & OpenClaw Gateway'),
      icon: <HardDrive size={15} />,
    },
  ];

  const activeSectionMeta = sections.find(item => item.id === section);
  const revisionShort = AGENTOPSDECK_BUILD.revision.slice(0, 7);

  return (
    <div className="aod-management-page flex min-h-0 w-full min-w-0 flex-col gap-3.5" aria-label={t('AgentOpsDeck management')}>
      <header className="aod-cp-header aod-management-header shrink-0 rounded-2xl border px-4 py-3 shadow-xs sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-blue-600/12 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300">
              <ShieldCheck size={17} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-black tracking-[-0.03em] text-slate-950 dark:text-slate-100 sm:text-lg">
                  {t('Control Plane')}
                </h2>
                <span className="rounded-lg bg-slate-100 px-2 py-0.5 font-mono text-[0.68rem] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  {`Hub v${AGENTOPSDECK_VERSION} · ${revisionShort}`}
                </span>
                {summary.total > 0 ? <ConnectionHealthPill connections={hubConnections} /> : null}
                {federationEnabled ? (
                  <Badge variant="muted" className="px-2 py-0.5 text-[0.65rem]">
                    <Link2 size={10} className="mr-1" aria-hidden="true" />
                    {t('Federation enabled')}
                  </Badge>
                ) : null}
              </div>
              <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                {activeSectionMeta?.description}
              </p>
            </div>
          </div>

          <nav
            className="aod-management-tabs aod-cp-tabs flex flex-wrap items-center gap-1 rounded-xl p-1"
            role="tablist"
            aria-label={t('Management sections')}
          >
            {sections.map(item => {
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={item.description}
                  onClick={() => selectSection(item.id)}
                  className={cn(
                    'aod-management-tab inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold transition',
                    active
                      ? 'is-active bg-blue-600 text-white shadow-xs'
                      : 'text-slate-600 hover:bg-white/80 hover:text-blue-700 dark:text-slate-300 dark:hover:bg-slate-800/80 dark:hover:text-blue-300',
                  )}
                >
                  {item.icon}
                  <span>{item.label}</span>
                  {item.badge ? (
                    <Badge
                      variant={active ? 'default' : 'muted'}
                      className={cn(
                        'px-1.5 py-0 text-[0.62rem]',
                        active && 'border-white/30 bg-white/20 text-white',
                        !active && item.badgeTone === 'warn' && 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/50 dark:text-amber-300',
                      )}
                    >
                      {item.badge}
                    </Badge>
                  ) : null}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {section === 'nodes' ? (
        <div className="min-w-0 space-y-3.5">
          {summary.degraded > 0 ? environmentHealth : null}
          <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
            <LazyHubConnectionsPanel initialConnections={hubConnections} />
          </Suspense>
        </div>
      ) : null}

      {section === 'federation' ? (
        <div className="min-w-0 space-y-3.5">
          <Card className="aod-federation-card aod-cp-surface border p-4 shadow-xs sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200/70 pb-3 dark:border-slate-700/70">
              <div className="min-w-0">
                <p className="text-[0.66rem] font-black uppercase tracking-[0.16em] text-blue-600 dark:text-blue-400">
                  {t('Multi-Hub Resource Federation')}
                </p>
                <h3 className="mt-0.5 text-base font-black tracking-[-0.03em] text-slate-950 dark:text-slate-100 sm:text-lg">
                  {t('Cross-Hub Pairing & Shared Sessions')}
                </h3>
                <p className="mt-0.5 max-w-3xl text-xs text-slate-500 dark:text-slate-400">
                  {t('Exchange mTLS pairing cards with other Hubs without restarting, manage paired import sources, and share local sessions with explicit read-only or bounded collaboration scopes.')}
                </p>
              </div>
              <Badge variant={federationEnabled ? 'running' : 'muted'} className="text-[0.68rem]">
                {federationEnabled ? t('Federation enabled') : t('Federation disabled')}
              </Badge>
            </div>
            <div className="mt-4">
              {federationEnabled ? (
                <Suspense fallback={<p role="status" className="text-xs text-slate-500">{t('Loading…')}</p>}>
                  <LazyMountedSessionsGroup desktop layout="management" />
                </Suspense>
              ) : (
                <div className="rounded-xl border border-dashed border-slate-300/80 bg-slate-50/70 p-4 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300">
                  <p className="font-bold text-slate-900 dark:text-slate-100">
                    {t('Cross-Hub Federation is opt-in and currently disabled on this Hub.')}
                  </p>
                  <p className="mt-1.5 leading-relaxed">
                    {t('To pair with another Hub over mTLS, set AOD_FEDERATION_ENABLED=true, AOD_FEDERATION_FILE, AOD_FEDERATION_IMPORT_ENABLED=true, and AOD_FEDERATION_EXPORT_ENABLED=true in the Hub environment, then restart the Hub.')}
                  </p>
                </div>
              )}
            </div>
          </Card>
        </div>
      ) : null}

      {section === 'access' ? (
        <div className="min-w-0">{usersPanel}</div>
      ) : null}

      {section === 'system' ? (
        <div className="min-w-0 space-y-4">
          <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
            <LazyAodSelfUpdatePanel mode="card" />
          </Suspense>

          <div className="grid gap-4 xl:grid-cols-2">
            <Card className="aod-mgmt-subcard aod-cp-surface border p-4 shadow-xs sm:p-5">
              <div className="flex items-start gap-2.5 border-b border-slate-200/70 pb-3 dark:border-slate-700/70">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-indigo-500/12 text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-300">
                  <Activity size={16} aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h3 className="text-sm font-black tracking-[-0.02em] text-slate-950 dark:text-slate-100">{t('Machine metrics')}</h3>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{t('Real-time host CPU, memory, and disk telemetry')}</p>
                </div>
              </div>
              <div className="mt-3.5">
                <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
                  <LazySystemMetricsPanel scope={recoveryScope} />
                </Suspense>
              </div>
            </Card>

            <Card className="aod-mgmt-subcard aod-cp-surface border p-4 shadow-xs sm:p-5">
              <div className="flex items-start gap-2.5 border-b border-slate-200/70 pb-3 dark:border-slate-700/70">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-blue-500/12 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300">
                  <BarChart3 size={16} aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h3 className="text-sm font-black tracking-[-0.02em] text-slate-950 dark:text-slate-100">{t('Usage aggregation')}</h3>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{t('On-demand token usage across groups, tags, and runtimes')}</p>
                </div>
              </div>
              <div className="mt-3.5">
                <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
                  <LazyUsageAggregationPanel scope={recoveryScope} />
                </Suspense>
              </div>
            </Card>
          </div>

          {openClawEnabled ? (
            <Card className="aod-mgmt-subcard aod-cp-surface space-y-4 border p-4 shadow-xs sm:p-5">
              <div className="flex items-start gap-2.5 border-b border-slate-200/70 pb-3 dark:border-slate-700/70">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-emerald-500/12 text-emerald-600 dark:bg-emerald-500/20 dark:text-emerald-300">
                  <Radio size={16} aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h3 className="text-sm font-black tracking-[-0.02em] text-slate-950 dark:text-slate-100">{t('OpenClaw Gateway')}</h3>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{t('Gateway status and read-only configuration workspace')}</p>
                </div>
              </div>
              <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
                <LazyGatewayStatus gateway={gateway} />
              </Suspense>
              <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
                <LazyFileBrowser
                  title={t('Gateway OpenClaw browser')}
                  description={t("Rooted at the server's configured OpenClaw home. Sensitive items are hidden/blocked; openclaw.json files are read-only and not downloadable.")}
                  mode="gateway"
                />
              </Suspense>
            </Card>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
