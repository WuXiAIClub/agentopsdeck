import { lazy, Suspense, useEffect, useState } from 'react';
import {
  Film,
  HardDrive,
  Link2,
  Server,
  ShieldCheck,
  Sliders,
  Users,
} from 'lucide-react';
import type { GatewayHealth } from '@agentopsdeck/shared';
import type { HubConnection } from '../api';
import { useI18n } from '../lib/i18n';
import { cn } from '../lib/cn';
import { Card } from './ui/card';
import { Badge } from './ui/badge';
import { ConnectionHealthPill, connectionHealthSummary } from './ConnectionHealth';
import { FileBrowser } from './FileBrowser';

const LazyGatewayStatus = lazy(() => import('./GatewayStatus').then(module => ({ default: module.GatewayStatus })));
const LazyAodSelfUpdatePanel = lazy(() => import('./AodSelfUpdatePanel'));
const LazyHubConnectionsPanel = lazy(() => import('./hub-connections').then(module => ({ default: module.HubConnectionsPanel })));
const LazyMediaLibrary = lazy(() => import('./MediaLibrary').then(module => ({ default: module.MediaLibrary })));
const LazyMountedSessionsGroup = lazy(() => import('./MountedSessionsGroup').then(module => ({ default: module.MountedSessionsGroup })));
const LazySystemMetricsPanel = lazy(() => import('./SystemMetricsPanel'));
const LazyUsageAggregationPanel = lazy(() => import('./UsageAggregationPanel'));

export type ManagementSection = 'connectors' | 'federation' | 'hub' | 'users' | 'media' | 'settings';

export function AodManagementPage({
  initialSection = 'connectors',
  gateway,
  hubConnections,
  environmentHealth,
  recoveryScope,
  usersPanel,
  settingsPanel,
}: {
  initialSection?: ManagementSection;
  gateway: GatewayHealth | undefined;
  hubConnections: HubConnection[];
  environmentHealth?: React.ReactNode;
  recoveryScope: string;
  usersPanel: React.ReactNode;
  settingsPanel: React.ReactNode;
}) {
  const { t } = useI18n();
  const [section, setSection] = useState<ManagementSection>(initialSection);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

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
  }[] = [
    {
      id: 'connectors',
      label: t('Connectors'),
      description: t('Nodes, health, terminal & execution policies'),
      icon: <Server size={16} />,
      ...(summary.total > 0 ? { badge: `${summary.enabled}/${summary.total}` } : {}),
    },
    {
      id: 'federation',
      label: t('Cross-Hub Federation'),
      description: t('Hot pairing, paired Hubs & shared sessions'),
      icon: <Link2 size={16} />,
      ...(federationEnabled ? { badge: t('On') } : {}),
    },
    {
      id: 'hub',
      label: t('Hub & System'),
      description: t('Updates, host metrics & usage snapshots'),
      icon: <HardDrive size={16} />,
    },
    {
      id: 'users',
      label: t('Users & Permissions'),
      description: t('Hub accounts, login keys & environment grants'),
      icon: <Users size={16} />,
    },
    {
      id: 'media',
      label: t('Media Library'),
      description: t('Shared media roots & video playback'),
      icon: <Film size={16} />,
    },
    {
      id: 'settings',
      label: t('Hub & App Settings'),
      description: t('Appearance, notifications, passkeys & updates'),
      icon: <Sliders size={16} />,
    },
  ];

  const activeSectionMeta = sections.find(item => item.id === section);

  return (
    <div className="aod-management-page flex min-h-0 w-full min-w-0 flex-col gap-4" aria-label={t('AgentOpsDeck management')}>
      <Card className="aod-management-header shrink-0 overflow-hidden border-white/80 bg-white/84 p-4 shadow-sm sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-500/10 px-2.5 py-0.5 text-[0.66rem] font-black uppercase tracking-[0.16em] text-blue-600 dark:bg-blue-500/20 dark:text-blue-300">
                <ShieldCheck size={12} />
                {t('AOD Management')}
              </span>
              {summary.total > 0 ? <ConnectionHealthPill connections={hubConnections} /> : null}
            </div>
            <h2 className="mt-1.5 text-2xl font-black tracking-[-0.045em] text-slate-950 sm:text-[1.7rem]">
              {t('Hub, Connectors & Access Control')}
            </h2>
            <p className="mt-1 max-w-3xl text-xs font-medium leading-relaxed text-slate-500 dark:text-slate-400 sm:text-sm">
              {activeSectionMeta?.description ?? t('Unified control center for Hub services, Connector nodes, users & permissions, media library, and workspace settings.')}
            </p>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => setSection('connectors')}
              className="aod-mgmt-stat rounded-2xl border border-slate-200/75 bg-white/80 px-3.5 py-2 text-right transition hover:border-blue-300"
            >
              <p className="text-[0.62rem] font-bold uppercase tracking-[0.12em] text-slate-400">{t('Connectors')}</p>
              <p className="mt-0.5 text-base font-black text-slate-900">{summary.total}</p>
            </button>
            <button
              type="button"
              onClick={() => setSection('connectors')}
              className="aod-mgmt-stat rounded-2xl border border-slate-200/75 bg-white/80 px-3.5 py-2 text-right transition hover:border-emerald-300"
            >
              <p className="text-[0.62rem] font-bold uppercase tracking-[0.12em] text-slate-400">{t('Healthy')}</p>
              <p className={cn('mt-0.5 text-base font-black', summary.degraded > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400')}>
                {summary.enabled}
              </p>
            </button>
            <button
              type="button"
              onClick={() => setSection('connectors')}
              className="aod-mgmt-stat rounded-2xl border border-slate-200/75 bg-white/80 px-3.5 py-2 text-right transition hover:border-red-300"
            >
              <p className="text-[0.62rem] font-bold uppercase tracking-[0.12em] text-slate-400">{t('Attention')}</p>
              <p className={cn('mt-0.5 text-base font-black', summary.degraded > 0 ? 'text-red-600 dark:text-red-400' : 'text-slate-900')}>
                {summary.degraded + summary.disabled}
              </p>
            </button>
          </div>
        </div>

        <div className="aod-management-tabs mt-4 flex flex-wrap gap-2 border-t border-slate-200/70 pt-3.5" role="tablist" aria-label={t('Management sections')}>
          {sections.map(item => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={item.description}
                onClick={() => setSection(item.id)}
                className={cn(
                  'aod-management-tab inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-bold transition',
                  active
                    ? 'is-active border-blue-500/80 bg-blue-600 text-white shadow-sm shadow-blue-600/20'
                    : 'border-slate-200/80 bg-white/75 text-slate-600 hover:border-blue-300 hover:bg-blue-50/70 hover:text-blue-700',
                )}
              >
                {item.icon}
                <span>{item.label}</span>
                {item.badge ? (
                  <Badge variant={active ? 'default' : 'muted'} className={cn('px-1.5 py-0 text-[0.62rem]', active && 'border-white/30 bg-white/20 text-white')}>
                    {item.badge}
                  </Badge>
                ) : null}
              </button>
            );
          })}
        </div>
      </Card>

      {section === 'connectors' ? (
        <div className="min-w-0 space-y-4">
          {openClawEnabled ? (
            <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
              <LazyGatewayStatus gateway={gateway} />
            </Suspense>
          ) : null}
          {summary.degraded > 0 ? environmentHealth : null}
          <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
            <LazyHubConnectionsPanel initialConnections={hubConnections} />
          </Suspense>
          {openClawEnabled ? (
            <FileBrowser
              title={t('Gateway OpenClaw browser')}
              description={t("Rooted at the server's configured OpenClaw home. Sensitive items are hidden/blocked; openclaw.json files are read-only and not downloadable.")}
              mode="gateway"
            />
          ) : null}
        </div>
      ) : null}

      {section === 'federation' ? (
        <div className="min-w-0 space-y-4">
          <Card className="aod-federation-card border-white/80 bg-white/84 p-4 shadow-sm sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200/70 pb-3.5 dark:border-slate-700/70">
              <div className="min-w-0">
                <p className="text-[0.68rem] font-black uppercase tracking-[0.16em] text-blue-600 dark:text-blue-400">
                  {t('Multi-Hub Resource Federation')}
                </p>
                <h3 className="mt-0.5 text-lg font-black tracking-[-0.03em] text-slate-950">
                  {t('Cross-Hub Pairing & Shared Sessions')}
                </h3>
                <p className="mt-1 max-w-3xl text-xs text-slate-500 dark:text-slate-400">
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
                <div className="rounded-2xl border border-dashed border-slate-300/80 bg-slate-50/70 p-4 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300">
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

      {section === 'hub' ? (
        <div className="min-w-0 space-y-4">
          <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
            <LazyAodSelfUpdatePanel mode="card" />
          </Suspense>
          <div className="grid gap-4 xl:grid-cols-2">
            <Card className="aod-mgmt-subcard border-white/80 bg-white/84 p-4 shadow-sm sm:p-5">
              <h3 className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">{t('Machine metrics')}</h3>
              <div className="mt-3">
                <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
                  <LazySystemMetricsPanel scope={recoveryScope} />
                </Suspense>
              </div>
            </Card>
            <Card className="aod-mgmt-subcard border-white/80 bg-white/84 p-4 shadow-sm sm:p-5">
              <h3 className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">{t('Usage aggregation')}</h3>
              <div className="mt-3">
                <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
                  <LazyUsageAggregationPanel scope={recoveryScope} />
                </Suspense>
              </div>
            </Card>
          </div>
        </div>
      ) : null}

      {section === 'users' ? (
        <div className="min-w-0">{usersPanel}</div>
      ) : null}

      {section === 'media' ? (
        <div className="min-w-0">
          <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
            <LazyMediaLibrary />
          </Suspense>
        </div>
      ) : null}

      {section === 'settings' ? (
        <div className="min-w-0">{settingsPanel}</div>
      ) : null}
    </div>
  );
}
