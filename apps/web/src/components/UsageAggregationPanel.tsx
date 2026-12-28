import {useEffect,useRef,useState} from 'react';
import { BarChart3, CheckCircle2, Clock, Filter, Info, RotateCcw, Search, XCircle } from 'lucide-react';
import type { WorkspacePreferences } from '@agentopsdeck/shared';
import {api,recoveryScope,type HubConnection} from '../api';
import {useI18n} from '../lib/i18n';
import {parseBindingReceipt} from '../lib/workspace-binding-receipt';
import {validUsageManifest,type UsageManifestView,type UsageTotals} from '../lib/usage-manifest';

/** On-demand, bounded snapshot UI. No background model call or polling; only a
 * UUID is remembered, and reload may only GET that original manifest. */
export default function UsageAggregationPanel({scope}:{scope:string}) {
  const{t,locale}=useI18n(),key=JSON.stringify(['usage-manifest-v1',scope]);
  const[prefs,setPrefs]=useState<WorkspacePreferences>(),[connections,setConnections]=useState<HubConnection[]>([]),[layouts,setLayouts]=useState<{id:string;name:string}[]>([]);
  const[group,setGroup]=useState(''),[tags,setTags]=useState(''),[mode,setMode]=useState<'all'|'any'>('all'),[connection,setConnection]=useState(''),[runtime,setRuntime]=useState(''),[layout,setLayout]=useState(''),[hours,setHours]=useState(24);
  const[pending,setPending]=useState<string|undefined>(()=>{try{return parseBindingReceipt(sessionStorage.getItem(key));}catch{return;}});
  const[manifest,setManifest]=useState<UsageManifestView>(),[busy,setBusy]=useState(false),[error,setError]=useState(false);
  const controller=useRef<AbortController|undefined>(undefined),lock=useRef(false);
  const valid=(abort:AbortController)=>controller.current===abort&&!abort.signal.aborted&&scope===recoveryScope();
  const accept=(v:UsageManifestView,id:string)=>{if(!validUsageManifest(v,id))throw Error('manifest');setManifest(v);};
  const action=async(a:'inspect'|'confirm'|'continue'|'cancel',id=pending)=>{
    const abort=controller.current;if(!abort||!valid(abort)||lock.current||!id)return;
    lock.current=true;setBusy(true);setError(false);
    try{const r=await api.usageManifest(id,a,abort.signal);if(valid(abort)){
      if(r.manifest)accept(r.manifest,id);
      else if(r.cancelled===true&&r.requestId===id){sessionStorage.removeItem(key);setPending(undefined);setManifest(undefined);}
      else throw Error('Invalid cancellation');
    }}
    catch{if(valid(abort))setError(true);}finally{if(controller.current===abort){lock.current=false;if(valid(abort))setBusy(false);}}
  };
  useEffect(()=>{
    const abort=new AbortController();controller.current=abort;lock.current=false;
    void Promise.all([api.workspacePreferences(abort.signal),api.websiteConnections(abort.signal),api.workspaceLayouts('saved',abort.signal)]).then(([p,c,l])=>{
      if(!valid(abort))return;setPrefs(p);setConnections(c.connections.filter(c=>c.status!=='disabled'&&!!c.nodeId));
      const parsed=l.content?JSON.parse(l.content):[];if(!Array.isArray(parsed))throw Error('layouts');
      setLayouts(parsed.filter((v:{id?:unknown;name?:unknown})=>typeof v.id==='string'&&typeof v.name==='string').map((v:{id:string;name:string})=>({id:v.id,name:v.name})));
    }).catch(()=>{if(valid(abort))setError(true);});
    if(pending)void action('inspect',pending);return()=>abort.abort();
  },[scope]);
  const selectedTags=[...new Set(tags.split(',').map(t=>t.trim()).filter(Boolean))];
  const prepare=async()=>{
    const abort=controller.current;if(!abort||!valid(abort)||lock.current||pending||selectedTags.length>8||selectedTags.some(t=>t.length>32))return;
    const id=crypto.randomUUID(),to=Date.now();
    try{sessionStorage.setItem(key,id);setPending(id);}catch{setError(true);return;}
    lock.current=true;setBusy(true);setError(false);
    try{const r=await api.prepareUsageManifest({requestId:id,from:Math.max(0,to-hours*3600000),to,bucketMs:3600000,tags:selectedTags,tagMode:mode,
      ...(group?{groupId:group}:{}),...(connection?{connectionId:connection}:{}),...(runtime?{runtime}:{}),...(layout?{layoutId:layout}:{})},abort.signal);
      if(valid(abort))accept(r.manifest,id);
    }catch{if(valid(abort))setError(true);}finally{if(controller.current===abort){lock.current=false;if(valid(abort))setBusy(false);}}
  };
  const forget=()=>{if(!manifest||!['complete','cancelled'].includes(manifest.state))return;
    try{sessionStorage.removeItem(key);setPending(undefined);setManifest(undefined);setError(false);}catch{setError(true);}};
  const metrics=(value:UsageTotals)=>Object.entries(value.metrics).map(([name,m])=>(
    <li key={name} className="aod-usage-metric-item flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/75 px-3 py-2 text-xs dark:border-slate-700/70 dark:bg-slate-800/55">
      <span className="font-bold text-slate-700 dark:text-slate-200">{name}</span>
      <span className="font-semibold tabular-nums text-slate-900 dark:text-slate-100">
        {m.knownSubtotal.toLocaleString(locale)} · <span className="font-medium text-slate-500 dark:text-slate-400">{t('Unknown samples: {count}',{count:m.unknownSampleCount})}</span>
      </span>
    </li>
  ));
  const controlClass='aod-panel-control h-9 w-full min-w-0 rounded-xl border border-slate-200/90 bg-white px-3 text-xs font-semibold text-slate-800 shadow-xs outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-500/15 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100';
  const fieldLabelClass='flex min-w-0 flex-col gap-1';
  const fieldCaptionClass='text-[11px] font-bold uppercase tracking-[0.1em] text-slate-500 dark:text-slate-400';
  const extraFilterCount = (mode !== 'all' ? 1 : 0) + (connection ? 1 : 0) + (runtime ? 1 : 0) + (layout ? 1 : 0);
  const rangePresets: { value: number; label: string }[] = [
    { value: 1, label: t('{count} hours', { count: 1 }) },
    { value: 24, label: t('{count} hours', { count: 24 }) },
    { value: 168, label: t('{count} days', { count: 7 }) },
    { value: 744, label: t('{count} days', { count: 31 }) },
  ];
  return <section aria-label={t('Usage by group, tag and environment')} className="aod-usage-panel space-y-3.5">
    <p className="aod-panel-note flex items-start gap-2 rounded-xl border border-slate-200/70 bg-slate-50/70 px-3 py-2 text-[11px] leading-relaxed text-slate-500 dark:border-slate-700/70 dark:bg-slate-800/50 dark:text-slate-400">
      <Info size={14} className="mt-0.5 shrink-0 text-slate-400" />
      <span>{t('Query-time membership, root-agent observations only. Overlapping groups are not additive. Missing usage is not zero; credit estimates are unavailable without verified rules.')}</span>
    </p>
    {busy&&<p role="status" className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200/80 bg-blue-50/80 px-3 py-1.5 text-xs font-semibold text-blue-700 dark:border-blue-500/35 dark:bg-blue-950/40 dark:text-blue-300"><Clock size={13} className="animate-spin" /><span>{t('Working…')}</span></p>}
    {error&&<p role="alert" className="rounded-xl border border-rose-200/80 bg-rose-50/80 px-3 py-2 text-xs font-semibold text-rose-700 dark:border-rose-500/35 dark:bg-rose-950/40 dark:text-rose-300">{t('Usage outcome unavailable. Inspect the original request; do not repeat collection.')}</p>}
    {!pending&&<fieldset disabled={busy||!prefs} className="aod-usage-fieldset space-y-3 border-0 p-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={fieldCaptionClass}>{t('Usage range')}</span>
        <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-slate-200/80 bg-slate-50/80 p-0.5 dark:border-slate-700 dark:bg-slate-800/70" role="group" aria-label={t('Usage range')}>
          {rangePresets.map(preset => (
            <button
              key={preset.value}
              type="button"
              aria-pressed={hours === preset.value}
              onClick={() => setHours(preset.value)}
              className={`rounded-lg px-2.5 py-1 text-[11px] font-bold transition ${hours === preset.value ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-600 hover:bg-white dark:text-slate-300 dark:hover:bg-slate-700'}`}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <label className={fieldLabelClass}><span className={fieldCaptionClass}>{t('Group')}</span><select name="usageaggregationpanel-select-1" value={group} onChange={e=>setGroup(e.target.value)} className={controlClass}><option value="">{t('No group filter')}</option>{prefs?.groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select></label>
        <label className={fieldLabelClass}><span className={fieldCaptionClass}>{t('Tags (comma separated)')}</span><input name="usageaggregationpanel-input-2" value={tags} maxLength={263} onChange={e=>setTags(e.target.value)} className={controlClass}/></label>
      </div>
      <details className="rounded-xl border border-slate-200/80 bg-slate-50/60 p-2.5 dark:border-slate-700/70 dark:bg-slate-800/40">
        <summary className="cursor-pointer text-xs font-bold text-slate-600 dark:text-slate-300">
          {t('More filters')}{extraFilterCount > 0 ? ` (${extraFilterCount})` : ''}
        </summary>
        <div className="mt-2.5 grid gap-2.5 sm:grid-cols-2">
          <label className={fieldLabelClass}><span className={fieldCaptionClass}>{t('Tag matching')}</span><select name="usageaggregationpanel-select-3" value={mode} onChange={e=>setMode(e.target.value as 'all'|'any')} className={controlClass}><option value="all">{t('All selected tags')}</option><option value="any">{t('Any selected tag')}</option></select></label>
          <label className={fieldLabelClass}><span className={fieldCaptionClass}>{t('Target environment')}</span><select name="usageaggregationpanel-select-4" value={connection} onChange={e=>setConnection(e.target.value)} className={controlClass}><option value="">{t('All environments')}</option>{connections.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
          <label className={fieldLabelClass}><span className={fieldCaptionClass}>{t('Agent runtime')}</span><select name="usageaggregationpanel-select-5" value={runtime} onChange={e=>setRuntime(e.target.value)} className={controlClass}><option value="">{t('All runtimes')}</option><option value="codex">Codex</option><option value="claude-code">Claude Code</option><option value="ghcp">GitHub Copilot</option><option value="antigravity">{t('Antigravity')}</option></select></label>
          <label className={fieldLabelClass}><span className={fieldCaptionClass}>{t('Layout scope')}</span><select name="usageaggregationpanel-select-6" value={layout} onChange={e=>setLayout(e.target.value)} className={controlClass}><option value="">{t('All layouts')}</option><option value="current">{t('Current layout')}</option>{layouts.filter(l=>l.id!=='current').map(l=><option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
        </div>
      </details>
      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <button
          type="button"
          disabled={selectedTags.length>8||selectedTags.some(t=>t.length>32)}
          onClick={()=>void prepare()}
          className="aod-panel-btn inline-flex h-9 items-center gap-1.5 rounded-xl bg-blue-600 px-4 text-xs font-bold text-white shadow-xs transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Filter size={13} />
          <span>{t('Preview usage scope')}</span>
        </button>
      </div>
    </fieldset>}
    {pending&&<div className="aod-usage-pending space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 dark:border-slate-700/70 dark:bg-slate-800/50">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 break-all text-xs font-medium text-slate-600 dark:text-slate-300">{t('Original request')}: <code className="rounded-md bg-slate-200/70 px-1.5 py-0.5 text-[11px] font-semibold text-slate-800 dark:bg-slate-700 dark:text-slate-100">{pending}</code></p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={busy} onClick={()=>void action('inspect')} className="aod-panel-btn-secondary inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200/90 bg-white px-3 text-xs font-bold text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800">
            <Search size={12} />
            <span>{t('Inspect usage request')}</span>
          </button>
          {!manifest&&<button type="button" disabled={busy} onClick={()=>void action('cancel')} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 text-xs font-bold text-rose-700 transition hover:bg-rose-100 disabled:opacity-50 dark:border-rose-500/35 dark:bg-rose-950/40 dark:text-rose-300"><XCircle size={12} /><span>{t('Cancel usage preview')}</span></button>}
        </div>
      </div>
      {manifest&&<>
        <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('Frozen members: {count}',{count:manifest.members.length})} · <span className="tabular-nums text-slate-500 dark:text-slate-400">{new Date(manifest.selection.from).toLocaleString(locale)} – {new Date(manifest.selection.to).toLocaleString(locale)}</span></p>
        <ul className="space-y-1.5">{manifest.members.map(m=><li key={m.requestId} className="aod-usage-member-row flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/75 bg-white/90 px-3 py-1.5 text-xs dark:border-slate-700/70 dark:bg-slate-900/70"><span className="min-w-0 truncate font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-100">{m.sessionId}</span><span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${m.state==='complete'?'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300':m.state==='unknown'?'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300':'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}>{m.state==='complete'?t('Snapshot collected'):m.state==='unknown'?t('Outcome unknown'):t('Not collected')}</span></li>)}</ul>
        {manifest.state==='prepared'&&<div className="flex flex-wrap items-center gap-2"><button type="button" disabled={busy||Date.now()>=manifest.expiresAt} onClick={()=>void action('confirm')} className="aod-panel-btn inline-flex h-8 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-bold text-white transition hover:bg-emerald-700 disabled:opacity-50"><CheckCircle2 size={12} /><span>{t('Confirm usage collection')}</span></button><button type="button" disabled={busy} onClick={()=>void action('cancel')} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 text-xs font-bold text-rose-700 transition hover:bg-rose-100 disabled:opacity-50 dark:border-rose-500/35 dark:bg-rose-950/40 dark:text-rose-300"><XCircle size={12} /><span>{t('Cancel usage preview')}</span></button></div>}
        {manifest.state==='collecting'&&<p className="rounded-lg border border-amber-200/80 bg-amber-50/80 px-3 py-2 text-xs font-medium text-amber-800 dark:border-amber-500/35 dark:bg-amber-950/40 dark:text-amber-300">{t('Incomplete collection: no combined total is available. Recovery only reads original snapshots.')}</p>}
        {manifest.state==='collecting'&&manifest.members.some(m=>m.state==='prepared')&&<button type="button" disabled={busy} onClick={()=>void action('continue')} className="aod-panel-btn inline-flex h-8 items-center gap-1.5 rounded-lg bg-blue-600 px-3 text-xs font-bold text-white transition hover:bg-blue-700 disabled:opacity-50">{t('Collect remaining undispatched members')}</button>}
        {manifest.result&&<div className="space-y-2.5 pt-1"><h4 className="inline-flex items-center gap-1.5 text-xs font-black uppercase tracking-[0.12em] text-slate-600 dark:text-slate-300"><BarChart3 size={13} className="text-blue-500" /><span>{t('Known token subtotal')}</span></h4><ul className="grid gap-2">{metrics(manifest.result.total)}</ul><details className="aod-usage-details rounded-xl border border-slate-200/80 bg-white/80 p-3 dark:border-slate-700/70 dark:bg-slate-900/60"><summary className="cursor-pointer text-xs font-bold text-slate-700 dark:text-slate-200">{t('Usage dimensions')}</summary><div className="mt-2.5 space-y-2.5">{manifest.result.groups.map(g=><section key={g.name} className="space-y-1.5"><h5 className="text-xs font-bold text-slate-700 dark:text-slate-200">{g.name}</h5><ul className="grid gap-1.5">{metrics(g)}</ul></section>)}</div></details></div>}
        {['complete','cancelled'].includes(manifest.state)&&<button type="button" disabled={busy} onClick={forget} className="aod-panel-btn-secondary inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200/90 bg-white px-3 text-xs font-bold text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"><RotateCcw size={12} /><span>{t('Start another usage query')}</span></button>}
      </>}
    </div>}
  </section>;
}
