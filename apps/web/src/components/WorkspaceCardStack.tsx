import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { SessionSummary } from '@agentopsdeck/shared';
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  LayoutGrid,
  Layers,
  Maximize2,
  Minimize2,
  Pause,
  Pin,
  PinOff,
  Play,
  Plus,
  X,
} from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { displayTitle, formatAgo } from '../lib/session-utils';
import {
  CARD_STACK_INTERVAL_OPTIONS,
  computeCardStackGrid,
  isLargeCardStackKind,
  normalizeCardStackConfig,
  rankCardStackItems,
  selectVisibleCardStackItems,
  type CardStackConfig,
  type CardStackDensity,
  type CardStackItem,
  type CardStackItemKind,
  type CardStackViewMode,
} from '../lib/card-stack';
import { ConnectorMark } from './ConnectorMark';
import { PaneToolbarScope } from './PaneToolbar';
import { CaptionOverflow } from './CaptionOverflow';
import './workspace-card-stack.css';

const AntigravityUsagePanel = lazy(() => import('./AntigravityUsagePanel'));
const GitRepoStatusPanel = lazy(() => import('./GitRepoStatusPanel'));
const WorkspaceDocker = lazy(() => import('./WorkspaceDocker'));
const WorkspaceBrowser = lazy(() => import('./WorkspaceBrowser').then(m => ({ default: m.WorkspaceBrowser })));
const WorkspaceTerminal = lazy(() => import('./WorkspaceTerminal'));
const WorkspaceFiles = lazy(() => import('./WorkspaceFiles'));

function storageKeyFor(scope: string, cardId: string) {
  return `agentopsdeck.card-stack:${JSON.stringify([scope || 'default', cardId])}`;
}

function readStoredConfig(key: string, initialConfig?: unknown): CardStackConfig {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return normalizeCardStackConfig(JSON.parse(raw));
  } catch {
    /* ignore */
  }
  return normalizeCardStackConfig(initialConfig);
}

function writeStoredConfig(key: string, config: CardStackConfig) {
  try {
    localStorage.setItem(key, JSON.stringify(config));
  } catch {
    /* Ignore storage quota errors */
  }
}

const StackSessionPane = memo(function StackSessionPane({
  session,
  active,
  renderPane,
}: {
  session: SessionSummary;
  active: boolean;
  renderPane: (session: SessionSummary, options?: { active?: boolean }) => ReactNode;
}) {
  return <>{renderPane(session, { active })}</>;
}, (prev, next) => prev.session === next.session && prev.active === next.active);

export type WorkspaceCardStackProps = {
  scope: string;
  cardId: string;
  initialConfig?: Record<string, unknown> | undefined;
  sessions: SessionSummary[];
  visible?: boolean | undefined;
  active?: boolean | undefined;
  renderPane: (session: SessionSummary, options?: { active?: boolean }) => ReactNode;
  onOpenStandalone?: ((session: SessionSummary) => void) | undefined;
  onVisibleSessionKeysChange?: ((sessionKeys: string[]) => void) | undefined;
};

export default function WorkspaceCardStack({
  scope,
  cardId,
  initialConfig,
  sessions,
  visible = true,
  active = false,
  renderPane,
  onOpenStandalone,
  onVisibleSessionKeysChange,
}: WorkspaceCardStackProps) {
  const { t } = useI18n();
  const storageKey = storageKeyFor(scope, cardId);
  const [config, setConfig] = useState<CardStackConfig>(() => readStoredConfig(storageKey, initialConfig));
  const [pageOffset, setPageOffset] = useState(0);
  const [focusedItemId, setFocusedItemId] = useState<string | undefined>(undefined);
  const [expandedItemId, setExpandedItemId] = useState<string | undefined>(undefined);
  const [pointerInside, setPointerInside] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const interactionPaused = pointerInside || focusInside || Boolean(expandedItemId);
  const [addSelection, setAddSelection] = useState('');
  const [boxSize, setBoxSize] = useState<{ width: number; height: number }>({ width: 720, height: 520 });
  const containerRef = useRef<HTMLDivElement>(null);

  const updateConfig = useCallback((updater: (prev: CardStackConfig) => CardStackConfig) => {
    setConfig(prev => {
      const next = updater(prev);
      writeStoredConfig(storageKey, next);
      return next;
    });
  }, [storageKey]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width > 0 && height > 0) {
        setBoxSize(prev => (Math.abs(prev.width - width) >= 12 || Math.abs(prev.height - height) >= 12 ? { width, height } : prev));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const sessionsByKey = useMemo(() => {
    const map = new Map<string, SessionSummary>();
    for (const session of sessions) map.set(session.sessionKey, session);
    return map;
  }, [sessions]);

  const ranked = useMemo(
    () => rankCardStackItems(config.items, sessionsByKey),
    [config.items, sessionsByKey],
  );

  const gridPlan = useMemo(
    () =>
      computeCardStackGrid({
        width: boxSize.width,
        height: boxSize.height,
        itemCount: ranked.length,
        viewMode: config.viewMode,
        density: config.density,
      }),
    [boxSize.width, boxSize.height, ranked.length, config.viewMode, config.density],
  );

  const effectiveGridPlan = useMemo(() => {
    if (expandedItemId && ranked.some(r => r.item.id === expandedItemId)) {
      return { mode: 'stack' as const, cols: 1, rows: 1, capacity: 1 };
    }
    return gridPlan;
  }, [expandedItemId, ranked, gridPlan]);

  const visibleEntries = useMemo(() => {
    if (expandedItemId) {
      const target = ranked.find(r => r.item.id === expandedItemId);
      if (target) return [target];
    }
    return selectVisibleCardStackItems({
      ranked,
      capacity: effectiveGridPlan.capacity,
      pageOffset,
      focusedItemId,
    });
  }, [ranked, effectiveGridPlan.capacity, pageOffset, focusedItemId, expandedItemId]);

  const visibleIdSet = useMemo(() => new Set(visibleEntries.map(entry => entry.item.id)), [visibleEntries]);

  // Auto-rotate / re-prioritize on the configured interval when visible and not hovered/focused.
  useEffect(() => {
    if (!visible || !config.autoRotate || interactionPaused || ranked.length <= gridPlan.capacity) return;
    const ms = Math.max(3, config.intervalSec) * 1000;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      setFocusedItemId(undefined);
      setPageOffset(prev => (prev + Math.max(1, gridPlan.capacity)) % Math.max(1, ranked.length));
    }, ms);
    return () => window.clearInterval(timer);
  }, [visible, config.autoRotate, interactionPaused, config.intervalSec, ranked.length, gridPlan.capacity]);

  // Report visible session keys before child DesktopSessionPane mounts live refresh.
  const visibleKeysSignature = visibleEntries
    .map(entry => (entry.item.kind === 'session' ? entry.item.sessionKey : undefined))
    .filter((key): key is string => Boolean(key))
    .join('\u0000');
  const onVisibleKeysRef = useRef(onVisibleSessionKeysChange);
  onVisibleKeysRef.current = onVisibleSessionKeysChange;

  useLayoutEffect(() => {
    const keys = visibleKeysSignature ? visibleKeysSignature.split('\u0000') : [];
    onVisibleKeysRef.current?.(keys);
  }, [visibleKeysSignature]);

  useEffect(() => () => {
    onVisibleKeysRef.current?.([]);
  }, []);

  const existingSessionKeys = useMemo(
    () => new Set(config.items.filter(i => i.kind === 'session' && i.sessionKey).map(i => i.sessionKey!)),
    [config.items],
  );

  const availableSessionsToAdd = useMemo(
    () => sessions.filter(s => !existingSessionKeys.has(s.sessionKey)),
    [sessions, existingSessionKeys],
  );

  const toolLabel = (kind: CardStackItemKind) => {
    switch (kind) {
      case 'antigravity-quota': return t('Antigravity Quota');
      case 'git-repo-status': return t('Git Status');
      case 'docker': return t('Docker Containers');
      case 'browser': return t('Browser');
      case 'terminal': return t('Terminal');
      case 'file-browser': return t('File Browser');
      case 'file-editor': return t('File Viewer / Editor');
      default: return t('Session');
    }
  };

  const itemLabel = (item: CardStackItem, session?: SessionSummary) => {
    if (item.kind === 'session') return session ? displayTitle(session) : (item.title || item.sessionKey || t('Session'));
    return item.title || toolLabel(item.kind);
  };

  const handleAddSelection = (value: string) => {
    if (!value) return;
    setAddSelection('');
    if (value.startsWith('session:')) {
      const key = value.slice('session:'.length);
      const sess = sessionsByKey.get(key);
      if (!sess || existingSessionKeys.has(key)) return;
      const newItem: CardStackItem = {
        id: `stack-item:${crypto.randomUUID()}`,
        kind: 'session',
        sessionKey: key,
        title: displayTitle(sess),
        addedAt: Date.now(),
      };
      updateConfig(prev => ({ ...prev, items: [...prev.items, newItem] }));
      setFocusedItemId(newItem.id);
      return;
    }
    if (value.startsWith('tool:')) {
      const kind = value.slice('tool:'.length) as CardStackItemKind;
      const newItem: CardStackItem = {
        id: `stack-item:${crypto.randomUUID()}`,
        kind,
        title: toolLabel(kind),
        addedAt: Date.now(),
      };
      updateConfig(prev => ({ ...prev, items: [...prev.items, newItem] }));
      setFocusedItemId(newItem.id);
    }
  };

  const removeItem = (id: string) => {
    updateConfig(prev => ({ ...prev, items: prev.items.filter(item => item.id !== id) }));
    if (focusedItemId === id) setFocusedItemId(undefined);
    if (expandedItemId === id) setExpandedItemId(undefined);
  };

  const togglePin = (id: string) => {
    updateConfig(prev => ({
      ...prev,
      items: prev.items.map(item => (item.id === id ? { ...item, pinned: !item.pinned } : item)),
    }));
  };

  const stepPage = (delta: number) => {
    if (ranked.length <= 1) return;
    setFocusedItemId(undefined);
    const step = Math.max(1, gridPlan.capacity);
    setPageOffset(prev => (prev + delta * step + ranked.length * 4) % ranked.length);
  };

  const renderTileBody = (entry: (typeof visibleEntries)[number]) => {
    const { item, session, isActive } = entry;
    if (item.kind === 'session') {
      if (!session) {
        return <div className="card-stack-empty"><div className="card-stack-empty-desc">{t('Session unavailable')}</div></div>;
      }
      return (
        <StackSessionPane
          session={session}
          active={Boolean(visible && active && isActive)}
          renderPane={renderPane}
        />
      );
    }
    if (item.kind === 'antigravity-quota') {
      return (
        <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
          <AntigravityUsagePanel scope={scope} cardId={item.id} />
        </Suspense>
      );
    }
    if (item.kind === 'git-repo-status') {
      return (
        <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
          <GitRepoStatusPanel scope={scope} cardId={item.id} />
        </Suspense>
      );
    }
    if (item.kind === 'docker') {
      return (
        <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
          <WorkspaceDocker scope={scope} />
        </Suspense>
      );
    }
    if (item.kind === 'browser') {
      return (
        <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
          <WorkspaceBrowser scope={scope} active={Boolean(visible && active)} />
        </Suspense>
      );
    }
    if (item.kind === 'terminal') {
      return (
        <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
          <WorkspaceTerminal scope={scope} cardId={item.id} />
        </Suspense>
      );
    }
    if (item.kind === 'file-browser' || item.kind === 'file-editor') {
      return (
        <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
          <WorkspaceFiles id={item.id} kind={item.kind} />
        </Suspense>
      );
    }
    return null;
  };

  return (
    <section
      className="card-stack-root"
      data-card-stack-id={cardId}
      onMouseEnter={() => setPointerInside(true)}
      onMouseLeave={() => setPointerInside(false)}
      onFocusCapture={() => setFocusInside(true)}
      onBlurCapture={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusInside(false);
      }}
    >
      <div className="card-stack-header">
        <div className="card-stack-header-group">
          <Plus size={13} aria-hidden="true" />
          <select
            name="card-stack-add"
            className="card-stack-select"
            aria-label={t('Add card to stack')}
            value={addSelection}
            onChange={e => handleAddSelection(e.target.value)}
          >
            <option value="">{t('Add card…')}</option>
            {availableSessionsToAdd.length > 0 && (
              <optgroup label={t('Sessions')}>
                {availableSessionsToAdd.map(sess => (
                  <option key={sess.sessionKey} value={`session:${sess.sessionKey}`}>
                    {displayTitle(sess)}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label={t('Tool cards')}>
              <option value="tool:antigravity-quota">{t('Antigravity Quota')}</option>
              <option value="tool:git-repo-status">{t('Git Status')}</option>
              <option value="tool:docker">{t('Docker Containers')}</option>
              <option value="tool:browser">{t('Browser')}</option>
              <option value="tool:terminal">{t('Terminal')}</option>
              <option value="tool:file-browser">{t('File Browser')}</option>
              <option value="tool:file-editor">{t('File Viewer / Editor')}</option>
            </optgroup>
          </select>
        </div>

        <div className="card-stack-header-group">
          <button
            type="button"
            className={`card-stack-btn${config.autoRotate ? ' is-active' : ''}`}
            onClick={() => updateConfig(prev => ({ ...prev, autoRotate: !prev.autoRotate }))}
            title={config.autoRotate ? t('Pause auto-switch') : t('Enable auto-switch')}
          >
            {config.autoRotate ? <Pause size={12} /> : <Play size={12} />}
            <span>{!config.autoRotate ? t('Paused') : interactionPaused ? t('Hover paused') : t('Auto')}</span>
          </button>
          <select
            name="card-stack-interval"
            className="card-stack-select"
            aria-label={t('Switch interval')}
            value={String(config.intervalSec)}
            onChange={e => updateConfig(prev => ({ ...prev, intervalSec: Number(e.target.value) || 10 }))}
          >
            {CARD_STACK_INTERVAL_OPTIONS.map(sec => (
              <option key={sec} value={String(sec)}>
                {`${sec}s`}
              </option>
            ))}
          </select>
        </div>

        <div className="card-stack-header-group">
          <button
            type="button"
            className={`card-stack-btn${config.viewMode !== 'stack' ? ' is-active' : ''}`}
            onClick={() =>
              updateConfig(prev => {
                const next: CardStackViewMode =
                  prev.viewMode === 'auto' ? 'wall' : prev.viewMode === 'wall' ? 'stack' : 'auto';
                return { ...prev, viewMode: next };
              })
            }
            title={t('Toggle photo wall / single stack')}
          >
            {gridPlan.mode === 'wall' ? <LayoutGrid size={12} /> : <Layers size={12} />}
            <span>
              {config.viewMode === 'auto'
                ? t('Auto Wall')
                : config.viewMode === 'wall'
                  ? t('Wall')
                  : t('Stack')}
            </span>
          </button>
          <select
            name="card-stack-density"
            className="card-stack-select"
            aria-label={t('Tile size')}
            value={config.density}
            onChange={e => updateConfig(prev => ({ ...prev, density: e.target.value as CardStackDensity }))}
          >
            <option value="compact">{t('Compact')}</option>
            <option value="comfortable">{t('Standard')}</option>
            <option value="spacious">{t('Large')}</option>
          </select>
        </div>

        <div className="card-stack-spacer" />

        {ranked.length > gridPlan.capacity && (
          <div className="card-stack-header-group">
            <button type="button" className="card-stack-btn" onClick={() => stepPage(-1)} aria-label={t('Previous cards')}>
              <ChevronLeft size={13} />
            </button>
            <span className="card-stack-badge">
              {visibleEntries.length}/{ranked.length}
            </span>
            <button type="button" className="card-stack-btn" onClick={() => stepPage(1)} aria-label={t('Next cards')}>
              <ChevronRight size={13} />
            </button>
          </div>
        )}
      </div>

      {ranked.length > 0 && (
        <div className="card-stack-strip" role="tablist" aria-label={t('Stacked cards')}>
          {ranked.map(entry => {
            const isShown = visibleIdSet.has(entry.item.id);
            const label = itemLabel(entry.item, entry.session);
            return (
              <div
                key={entry.item.id}
                role="tab"
                aria-selected={isShown}
                className={`card-stack-chip${isShown ? ' is-visible' : ''}`}
                onClick={() => setFocusedItemId(entry.item.id)}
                title={label}
              >
                <span className={`card-stack-chip-dot${entry.isActive ? ' is-live' : ''}`} aria-hidden="true" />
                <span>{label}</span>
                {entry.item.pinned && <Pin size={10} aria-hidden="true" />}
                <button
                  type="button"
                  className="card-stack-chip-remove"
                  aria-label={t('Remove card')}
                  onClick={e => {
                    e.stopPropagation();
                    removeItem(entry.item.id);
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div
        ref={containerRef}
        className="card-stack-grid"
        style={{
          gridTemplateColumns: `repeat(${effectiveGridPlan.cols}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${effectiveGridPlan.rows}, minmax(0, 1fr))`,
        }}
      >
        {visibleEntries.length === 0 ? (
          <div className="card-stack-empty">
            <Layers size={24} aria-hidden="true" />
            <div className="card-stack-empty-title">{t('Card Stack Group')}</div>
            <div className="card-stack-empty-desc">
              {t('Add sessions or tool cards above. Recently updated cards surface automatically, and larger containers expand into a dynamic photo wall.')}
            </div>
          </div>
        ) : (
          visibleEntries.map(entry => {
            const label = itemLabel(entry.item, entry.session);
            return (
              <article
                key={entry.item.id}
                className={`card-stack-tile${entry.isActive ? ' is-live' : ''}`}
                data-stack-item-id={entry.item.id}
                data-card-size={isLargeCardStackKind(entry.item.kind) ? "large" : "small"}
              >
                <PaneToolbarScope key={entry.item.id}>
                  {(slot, statusSlot) => (
                    <>
                      <div className="card-stack-tile-bar">
                        <span className={`card-stack-chip-dot${entry.isActive ? ' is-live' : ''}`} aria-hidden="true" />
                        <span className="card-stack-tile-title" title={label}>{label}</span>
                        {entry.session && <ConnectorMark session={entry.session} compact />}
                        <CaptionOverflow captionSelector=".card-stack-tile-bar" titleSelector=".card-stack-tile-title">
                          {statusSlot}
                          {slot}
                        </CaptionOverflow>
                        {entry.updatedAt > 0 && (
                          <time className="card-stack-tile-time">{formatAgo(entry.updatedAt)}</time>
                        )}
                        <div className="card-stack-tile-actions">
                          <button
                            type="button"
                            className={`card-stack-icon-btn${expandedItemId === entry.item.id ? ' is-active' : ''}`}
                            title={expandedItemId === entry.item.id ? t('Restore card size') : t('Expand card')}
                            aria-label={expandedItemId === entry.item.id ? t('Restore card size') : t('Expand card')}
                            onClick={() => setExpandedItemId(prev => (prev === entry.item.id ? undefined : entry.item.id))}
                          >
                            {expandedItemId === entry.item.id ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                          </button>
                          <button
                            type="button"
                            className={`card-stack-icon-btn${entry.item.pinned ? ' is-active' : ''}`}
                            title={entry.item.pinned ? t('Unpin card') : t('Pin card')}
                            aria-label={entry.item.pinned ? t('Unpin card') : t('Pin card')}
                            onClick={() => togglePin(entry.item.id)}
                          >
                            {entry.item.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                          </button>
                          {entry.session && onOpenStandalone && (
                            <button
                              type="button"
                              className="card-stack-icon-btn"
                              title={t('Open as standalone session card')}
                              aria-label={t('Open as standalone session card')}
                              onClick={() => onOpenStandalone(entry.session!)}
                            >
                              <ExternalLink size={12} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="card-stack-icon-btn"
                            title={t('Remove card')}
                            aria-label={t('Remove card')}
                            onClick={() => removeItem(entry.item.id)}
                          >
                            <X size={12} />
                          </button>
                        </div>
                      </div>
                      <div className="card-stack-tile-body">
                        {renderTileBody(entry)}
                      </div>
                    </>
                  )}
                </PaneToolbarScope>
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}
