import { useEffect, useState } from 'react';
import type { ConnectorCapabilities, SessionSummary } from '@agentopsdeck/shared';
import { api, type HubSessionsState } from '../api';
import { useI18n } from '../lib/i18n';
import { sessionChannelRoute } from '../lib/channel-routes';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Badge } from './ui/badge';

/** Route inventory, not a fabricated probe of third-party delivery health. */
export function ChannelsPage({ sessions, onOpenSession }: { sessions: HubSessionsState; onOpenSession?: (session: SessionSummary) => void }) {
  const { t } = useI18n();
  const [generation, setGeneration] = useState(0);
  const [inventory, setInventory] = useState<Record<string, { caps?: ConnectorCapabilities; unavailable?: boolean }>>({});
  const [loading, setLoading] = useState(true);
  const connections = sessions.connections ?? [];
  const identity = JSON.stringify(connections.map(connection => [connection.id, connection.ownerUserId, connection.connectorUrl, connection.updatedAt, connection.status]));
  useEffect(() => {
    let active = true;
    setInventory({}); setLoading(true);
    void Promise.all(connections.map(async connection => {
      if (connection.status === 'disabled') return [connection.id, { unavailable: true }] as const;
      try { return [connection.id, { caps: await api.hubConnectionCapabilities(connection.id) }] as const; }
      catch { return [connection.id, { unavailable: true }] as const; }
    })).then(rows => { if (active) { setInventory(Object.fromEntries(rows)); setLoading(false); } });
    return () => { active = false; };
  }, [identity, generation]);
  const totalRoutes = sessions.groups.flatMap(group => group.sessions).filter(session => Boolean(sessionChannelRoute(session))).length;
  return <section className="space-y-4">
    <Card className="overflow-hidden border-white/80 bg-white/82 p-4 shadow-sm sm:p-5">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-[0.68rem] font-black uppercase tracking-[0.18em] text-blue-600">{t('Delivery routes')}</p>
          <h1 className="mt-1 text-2xl font-black tracking-[-0.045em] text-slate-950">{t('Channels')}</h1>
          <p className="mt-1 text-xs font-medium text-slate-500 sm:text-sm">{t('Delivery routes by environment. Connector access does not prove an external channel is online.')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="muted" className="px-2.5 py-1 text-[0.68rem] font-bold">{connections.length} {t('environments')} · {totalRoutes} {t('routes')}</Badge>
          <Button variant="secondary" size="sm" disabled={loading} onClick={() => setGeneration(value => value + 1)}>{t(loading ? 'Loading…' : 'Refresh')}</Button>
        </div>
      </header>
    </Card>
    {!connections.length ? <Card role="status" className="border-white/80 bg-white/82 p-6 text-center text-sm text-slate-600 shadow-sm">{t('No environments available. Add or enable a Connector in Gateway.')}</Card> : null}
    <div className="grid gap-4">
      {connections.map(connection => {
        const row = inventory[connection.id];
        const routes = sessions.groups.flatMap(group => group.sessions).filter(session => (session as SessionSummary & { envConnectionId?: string }).envConnectionId === connection.id)
          .flatMap(session => { const route = sessionChannelRoute(session); return route ? [{ session, ...route }] : []; });
        const scopes = row?.caps?.scopes ?? [];
        const canSend = scopes.includes('messages:send');
        const hasLiveEvents = scopes.includes('events:read') && Boolean(row?.caps?.features.events);
        const hasMirror = scopes.includes('messages:mirror');
        return <Card key={connection.id} className="border-white/80 bg-white/82 p-4 shadow-sm sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="truncate text-base font-black tracking-[-0.02em] text-slate-950">{connection.environmentLabel || connection.label}</h2>
              <p className="mt-0.5 text-xs text-slate-500">{connection.kind} · {connection.id}</p>
            </div>
            <Badge variant={connection.status === 'enabled' ? 'running' : 'muted'} className="px-2.5 py-0.5 text-[0.65rem] font-bold uppercase">{t(connection.status)}</Badge>
          </div>
          {loading ? <p role="status" className="mt-3 text-sm text-slate-500">{t('Loading delivery capabilities…')}</p> : row?.unavailable ? <p role="status" className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">{t('Capabilities unavailable. Check connection, read permission and Connector version.')}</p> : <div className="mt-3 flex flex-wrap gap-2 text-xs font-semibold">
            <span className={canSend ? 'rounded-xl border border-emerald-200 bg-emerald-50/80 px-3 py-1.5 text-emerald-800' : 'rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-slate-600'}>{t('Web chat')} · {t(canSend ? 'Send permitted' : 'Read only')}</span>
            <span className={hasLiveEvents ? 'rounded-xl border border-blue-200 bg-blue-50/80 px-3 py-1.5 text-blue-800' : 'rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-slate-600'}>{t('Live events')} · {t(hasLiveEvents ? 'Available' : 'Unavailable')}</span>
            <span className={hasMirror ? 'rounded-xl border border-violet-200 bg-violet-50/80 px-3 py-1.5 text-violet-800' : 'rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-slate-600'}>{t('Channel mirror')} · {t(hasMirror ? 'Permission configured' : 'Not permitted')}</span>
          </div>}
          <div className="mt-4 border-t border-slate-200/70 pt-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-black uppercase tracking-[0.14em] text-slate-500">{t('Known external routes')}</h3>
              <span className="text-xs font-semibold text-slate-400">{routes.length}</span>
            </div>
            {routes.length ? <ul className="mt-2.5 grid gap-2 sm:grid-cols-2">{routes.map(route => <li key={route.session.sessionKey}><button type="button" disabled={!onOpenSession} onClick={() => onOpenSession?.(route.session)} className="flex w-full min-w-0 items-center justify-between gap-3 rounded-2xl border border-slate-200/70 bg-white/85 px-3.5 py-2.5 text-left transition hover:border-blue-300 hover:bg-blue-50/70"><span className="min-w-0 truncate text-sm font-bold text-slate-900">{route.session.title}</span><span className="shrink-0 rounded-lg bg-slate-100 px-2 py-0.5 text-[0.68rem] font-semibold text-slate-600">{route.channel} · {t(route.shape)}</span></button></li>)}</ul> : <p className="mt-2 rounded-xl bg-slate-50/80 px-3 py-2.5 text-xs text-slate-500">{t('No external routes in the visible session list. Codex and Hermes use web chat; this is not a connection error.')}</p>}
            <p className="mt-2 text-[0.7rem] text-slate-400">{t('Routes come from visible external channel sessions, not a complete account inventory. Sending still checks runtime and session permissions.')}</p>
          </div>
        </Card>;
      })}
    </div>
  </section>;
}
