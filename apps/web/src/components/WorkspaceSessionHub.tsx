import { lazy, memo, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type MouseEvent as ReactMouseEvent, type DragEvent as ReactDragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { SessionSummary, WorkspaceProject } from '@agentopsdeck/shared';
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  Folder,
  FolderPlus,
  LayoutList,
  Layers,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCcw,
  Search,
  Send,
  Share2,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { openMountedSessions, recoveryEpoch, recoveryScope } from '../api';
import { projectsApi } from '../lib/projects-api';
import { ProjectSelector } from './ProjectSelector';
import type { MountedSession } from '../lib/mounted-sessions';
import { FederatedBindingContext } from '../lib/federated-scope';
import { isFederationShareEnabled } from '../lib/federation-share';
const LazyQuickShareSessionDialog = lazy(() => import('./QuickShareSessionDialog').then(module => ({ default: module.QuickShareSessionDialog })));
const QuickShareSessionDialog = (props: ComponentProps<typeof LazyQuickShareSessionDialog>) => <Suspense fallback={null}><LazyQuickShareSessionDialog {...props} /></Suspense>;
import { readCardConfig, writeCardConfig, type SyncedCardConfig } from '../lib/card-config-sync';
import { SessionHubAutoScrollContext } from './AutoScrollControl';
import { Transcript } from './MountedTranscript';
import { useI18n } from '../lib/i18n';
import { displayTitle, effectiveSessionStatus, formatAgo, sessionStatusLabel } from '../lib/session-utils';
import { hasQueueBlockingRun } from '../lib/live-session';
import { useVisibleSessions } from '../lib/visible-sessions';
import { sessionRuntimeUi } from '../lib/session-runtime-ui';
import { handleContextMenuKeyDown, useContextMenuPosition } from '../lib/context-menu-position';
import { beginSessionCardDrag, endSessionCardDrag, sessionCardDragType } from '../lib/session-card-drag';
import { ConnectorMark, connectorIdentity } from './ConnectorMark';
import { moveWorkspaceGroup, moveWorkspaceSession, removeWorkspaceGroup } from '../lib/workspace-organization';
import {
  buildHubSessionGroups,
  filterAndSortHubSessions,
  hubGroupOverrideKey,
  resolveHubContextTarget,
  type HubFilterTab,
} from '../lib/session-hub-list';
import { useWorkspacePreferences, WorkspacePreferenceNotice } from './WorkspacePreferences';
import { SessionOrganizationActions } from './SessionOrganization';
import { SessionAvatarIcon } from './SessionAvatarIcon';
import { PaneToolbarScope } from './PaneToolbar';
import { CaptionOverflow } from './CaptionOverflow';
import { CaptionIconButton } from './CaptionIconButton';
import { ResourceAction, ResourceTitle, ResourceToolbar } from './ResourceToolbar';
import { editText } from './ui/edit-text';
import { confirmAction } from './ui/confirm';
import './workspace-session-hub.css';

export { filterAndSortHubSessions };

export type SessionHubActions = {
  savingSessionKey?: string | undefined;
  showHidden?: boolean | undefined;
  showArchived?: boolean | undefined;
  onToggleShowHidden?: (() => void) | undefined;
  onToggleShowArchived?: (() => void) | undefined;
  onPinChange?: ((session: SessionSummary, pinned: boolean) => void) | undefined;
  onHideChange?: ((session: SessionSummary, hidden: boolean) => void) | undefined;
  onArchiveChange?: ((session: SessionSummary, archived: boolean) => void) | undefined;
  onDelete?: ((session: SessionSummary) => void) | undefined;
  onRename?: ((session: SessionSummary) => void) | undefined;
  onQuickMessage?: ((session: SessionSummary) => void) | undefined;
  onModel?: ((session: SessionSummary) => void) | undefined;
};

type HubContextMenuState =
  | { kind: 'session'; sessionKey: string; x: number; y: number }
  | { kind: 'mounted'; mountId: string; label?: string | undefined; x: number; y: number }
  | { kind: 'group'; groupId: string; groupKind: 'pinned' | 'custom' | 'ungrouped'; x: number; y: number }
  | { kind: 'blank'; x: number; y: number };

const dragType = sessionCardDragType;
const groupDragType = 'application/x-agentopsdeck-group';

function storageKeyFor(scope: string, cardId: string, suffix: string) {
  return `agentopsdeck.session-hub:${JSON.stringify([scope || 'default', cardId, suffix])}`;
}

function readStoredString(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeStoredString(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Ignore storage quota errors */
  }
}

const HubSessionStage = memo(function HubSessionStage({
  session,
  active,
  renderPane,
}: {
  session: SessionSummary;
  active: boolean;
  renderPane: (session: SessionSummary, options?: { active?: boolean }) => ReactNode;
}) {
  return <>{renderPane(session, { active })}</>;
});

function HubContextMenu({
  menu,
  sessions,
  flat,
  collapsedOverrides,
  onToggleFlat,
  onCreateSession,
  onCreateGroup,
  onRenameGroup,
  onToggleGroupCollapsed,
  onMoveGroup,
  onRemoveGroup,
  onOpenStandalone,
  onShareSession,
  onMountedOpenDesktop,
  onMountedHide,
  onMountedLeave,
  sessionActions,
  onClose,
}: {
  menu: HubContextMenuState;
  sessions: readonly SessionSummary[];
  flat: boolean;
  collapsedOverrides: Readonly<Record<string, boolean>>;
  onToggleFlat: () => void;
  onCreateSession?: ((targetGroupId?: string) => void) | undefined;
  onCreateGroup: () => void;
  onRenameGroup: (groupId: string) => void;
  onToggleGroupCollapsed: (groupKind: 'custom' | 'ungrouped', groupId?: string) => void;
  onMoveGroup: (groupId: string, direction: -1 | 1) => void;
  onRemoveGroup: (groupId: string) => void;
  onOpenStandalone?: ((session: SessionSummary) => void) | undefined;
  onShareSession?: ((session: SessionSummary) => void) | undefined;
  onMountedOpenDesktop?: ((mountId: string, label?: string) => void) | undefined;
  onMountedHide?: ((mountId: string) => void) | undefined;
  onMountedLeave?: ((mountId: string) => void) | undefined;
  sessionActions?: SessionHubActions | undefined;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { value: preferences, ready: prefsReady, saving: prefsSaving } = useWorkspacePreferences();
  const menuRef = useRef<HTMLDivElement>(null);
  useContextMenuPosition(true, menu, menuRef, { autoFocus: true });

  useEffect(() => {
    const closeOnOutside = (event: PointerEvent) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) return;
      onClose();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    const closeOnViewport = () => onClose();
    document.addEventListener('pointerdown', closeOnOutside, true);
    window.addEventListener('keydown', closeOnEscape, true);
    window.addEventListener('resize', closeOnViewport);
    window.addEventListener('agentopsdeck:auth-required', closeOnViewport);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside, true);
      window.removeEventListener('keydown', closeOnEscape, true);
      window.removeEventListener('resize', closeOnViewport);
      window.removeEventListener('agentopsdeck:auth-required', closeOnViewport);
    };
  }, [onClose]);

  if (menu.kind === 'session') {
    const session = sessions.find(item => item.sessionKey === menu.sessionKey);
    if (!session) return null;
    const isHidden = Boolean(session.hidden);
    const isArchived = Boolean(session.archived);
    const isPinned = Boolean(session.pinned);
    const saving = sessionActions?.savingSessionKey === session.sessionKey;
    const canDelete = sessionRuntimeUi(session).deleteSession;
    return createPortal(
      <div
        ref={menuRef}
        data-font-area="sessions"
        data-hub-context-menu="session"
        className="cp-context-menu session-list-context-menu workspace-session-hub-menu"
        style={{ left: menu.x, top: menu.y }}
        role="menu"
        aria-label={t('Session actions')}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
        onContextMenu={event => event.preventDefault()}
        onKeyDown={event => handleContextMenuKeyDown(event, onClose)}
      >
        <div className="session-list-context-head">
          <span className="session-list-context-head-icon" aria-hidden="true"><Bot size={14} /></span>
          <div className="session-list-context-head-text">
            <strong>{displayTitle(session)}</strong>
            <small>{session.agentId ?? session.sessionRef?.runtimeId ?? session.model ?? t('Session')}</small>
          </div>
        </div>
        {sessionActions?.onQuickMessage && (
          <button
            type="button"
            role="menuitem"
            disabled={saving || isArchived}
            className="session-list-context-item is-primary"
            onClick={() => { sessionActions.onQuickMessage?.(session); onClose(); }}
          >
            <span className="session-list-context-item-main"><Send size={14} aria-hidden="true" /><span>{t('Quick message')}</span></span>
          </button>
        )}
        {onOpenStandalone && (
          <button
            type="button"
            role="menuitem"
            className="session-list-context-item"
            onClick={() => { onOpenStandalone(session); onClose(); }}
          >
            <span className="session-list-context-item-main"><ExternalLink size={14} aria-hidden="true" /><span>{t('Pop out to standalone card')}</span></span>
          </button>
        )}
        {onShareSession && isFederationShareEnabled() && (
          <button
            type="button"
            role="menuitem"
            disabled={saving}
            className="session-list-context-item"
            onClick={() => { onShareSession(session); onClose(); }}
          >
            <span className="session-list-context-item-main"><Share2 size={14} aria-hidden="true" /><span>{t('Share to Hub…')}</span></span>
          </button>
        )}
        {sessionActions?.onModel && (
          <button
            type="button"
            role="menuitem"
            disabled={saving}
            className="session-list-context-item"
            onClick={() => { sessionActions.onModel?.(session); onClose(); }}
          >
            <span className="session-list-context-item-main"><Bot size={14} aria-hidden="true" /><span>{t('Session model')}</span></span>
          </button>
        )}
        <SessionOrganizationActions sessionKey={session.sessionKey} />
        <div className="session-list-context-divider" role="separator" />
        {sessionActions?.onRename && (
          <button
            type="button"
            role="menuitem"
            disabled={saving}
            className="session-list-context-item"
            onClick={() => { sessionActions.onRename?.(session); onClose(); }}
          >
            <span className="session-list-context-item-main"><Pencil size={14} aria-hidden="true" /><span>{t('Rename session')}</span></span>
          </button>
        )}
        {sessionActions?.onPinChange && (
          <button
            type="button"
            role="menuitem"
            disabled={saving}
            className="session-list-context-item"
            onClick={() => { sessionActions.onPinChange?.(session, !isPinned); onClose(); }}
          >
            <span className="session-list-context-item-main">
              {isPinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
              <span>{t(isPinned ? 'Unpin session' : 'Pin session')}</span>
            </span>
          </button>
        )}
        {sessionActions?.onHideChange && (
          <button
            type="button"
            role="menuitem"
            disabled={saving}
            className="session-list-context-item"
            onClick={() => { sessionActions.onHideChange?.(session, !isHidden); onClose(); }}
          >
            <span className="session-list-context-item-main">
              {isHidden ? <Eye size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />}
              <span>{t(isHidden ? 'Restore session' : 'Hide session')}</span>
            </span>
          </button>
        )}
        {sessionActions?.onArchiveChange && (
          <button
            type="button"
            role="menuitem"
            disabled={saving}
            className="session-list-context-item"
            onClick={() => { sessionActions.onArchiveChange?.(session, !isArchived); onClose(); }}
          >
            <span className="session-list-context-item-main">
              {isArchived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />}
              <span>{t(isArchived ? 'Unarchive session' : 'Archive session')}</span>
            </span>
          </button>
        )}
        {sessionActions?.onDelete && (
          <>
            <div className="session-list-context-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              disabled={saving || !canDelete}
              title={!canDelete ? t('Native session deletion is not supported by this Agent') : undefined}
              className="session-list-context-item is-danger"
              onClick={() => { sessionActions.onDelete?.(session); onClose(); }}
            >
              <span className="session-list-context-item-main"><Trash2 size={14} aria-hidden="true" /><span>{t('Delete session…')}</span></span>
            </button>
          </>
        )}
      </div>,
      document.body,
    );
  }

  if (menu.kind === 'mounted') {
    return createPortal(
      <div
        ref={menuRef}
        data-font-area="sessions"
        data-hub-context-menu="mounted"
        className="cp-context-menu session-list-context-menu workspace-session-hub-menu"
        style={{ left: menu.x, top: menu.y }}
        role="menu"
        aria-label={t('Shared sessions')}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
        onContextMenu={event => event.preventDefault()}
        onKeyDown={event => handleContextMenuKeyDown(event, onClose)}
      >
        <div className="session-list-context-head">
          <span className="session-list-context-head-icon" aria-hidden="true"><Share2 size={14} /></span>
          <div className="session-list-context-head-text">
            <strong>{menu.label ?? menu.mountId.slice(0, 8)}</strong>
            <small>{t('Shared sessions')}</small>
          </div>
        </div>
        {onMountedOpenDesktop && (
          <button
            type="button"
            role="menuitem"
            className="session-list-context-item is-primary"
            onClick={() => { onMountedOpenDesktop(menu.mountId, menu.label); onClose(); }}
          >
            <span className="session-list-context-item-main"><ExternalLink size={14} aria-hidden="true" /><span>{t('Open on my desktop')}</span></span>
          </button>
        )}
        {onMountedHide && (
          <button
            type="button"
            role="menuitem"
            className="session-list-context-item"
            onClick={() => { onMountedHide(menu.mountId); onClose(); }}
          >
            <span className="session-list-context-item-main"><EyeOff size={14} aria-hidden="true" /><span>{t('Hide from my list')}</span></span>
          </button>
        )}
        {onMountedLeave && (
          <>
            <div className="session-list-context-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="session-list-context-item is-danger"
              onClick={() => { onMountedLeave(menu.mountId); onClose(); }}
            >
              <span className="session-list-context-item-main"><Trash2 size={14} aria-hidden="true" /><span>{t('Leave shared chat')}</span></span>
            </button>
          </>
        )}
      </div>,
      document.body,
    );
  }

  if (menu.kind === 'group') {
    const customIndex = menu.groupKind === 'custom'
      ? preferences.groups.findIndex(group => group.id === menu.groupId)
      : -1;
    const customGroup = customIndex >= 0 ? preferences.groups[customIndex] : undefined;
    const overrideKey = menu.groupKind === 'custom'
      ? hubGroupOverrideKey('custom', customGroup?.id)
      : menu.groupKind === 'ungrouped'
        ? hubGroupOverrideKey('ungrouped')
        : undefined;
    const persistedCollapsed = menu.groupKind === 'custom'
      ? Boolean(customGroup?.collapsed)
      : menu.groupKind === 'ungrouped'
        ? Boolean(preferences.ungroupedCollapsed)
        : false;
    const isCollapsed = overrideKey && overrideKey in collapsedOverrides
      ? Boolean(collapsedOverrides[overrideKey])
      : persistedCollapsed;
    const groupTitle = menu.groupKind === 'custom'
      ? (customGroup?.name ?? t('Group'))
      : menu.groupKind === 'pinned'
        ? t('Pinned sessions')
        : t('Ungrouped');
    return createPortal(
      <div
        ref={menuRef}
        data-font-area="sessions"
        data-hub-context-menu="group"
        className="cp-context-menu session-list-context-menu workspace-session-hub-menu"
        style={{ left: menu.x, top: menu.y }}
        role="menu"
        aria-label={t('Group actions')}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
        onContextMenu={event => event.preventDefault()}
        onKeyDown={event => handleContextMenuKeyDown(event, onClose)}
      >
        <div className="session-list-context-head">
          <span className="session-list-context-head-icon" aria-hidden="true"><Folder size={14} /></span>
          <div className="session-list-context-head-text">
            <strong>{groupTitle}</strong>
            <small>{t('Session group')}</small>
          </div>
        </div>
        {onCreateSession && (
          <button
            type="button"
            role="menuitem"
            className="session-list-context-item is-primary"
            onClick={() => { onCreateSession(menu.groupKind === 'custom' ? menu.groupId : undefined); onClose(); }}
          >
            <span className="session-list-context-item-main"><Plus size={14} aria-hidden="true" /><span>{t('New session')}</span></span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          disabled={!prefsReady || prefsSaving || preferences.groups.length >= 100}
          className="session-list-context-item"
          onClick={() => { onClose(); onCreateGroup(); }}
        >
          <span className="session-list-context-item-main"><FolderPlus size={14} aria-hidden="true" /><span>{t('New group')}</span></span>
        </button>
        {(menu.groupKind === 'custom' || menu.groupKind === 'ungrouped') && (
          <button
            type="button"
            role="menuitem"
            className="session-list-context-item"
            onClick={() => {
              onToggleGroupCollapsed(menu.groupKind === 'custom' ? 'custom' : 'ungrouped', customGroup?.id);
              onClose();
            }}
          >
            <span className="session-list-context-item-main">
              {isCollapsed ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
              <span>{t(isCollapsed ? 'Expand group' : 'Collapse group')}</span>
            </span>
          </button>
        )}
        {customGroup && (
          <>
            <div className="session-list-context-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              disabled={!prefsReady || prefsSaving}
              className="session-list-context-item"
              onClick={() => { onClose(); onRenameGroup(customGroup.id); }}
            >
              <span className="session-list-context-item-main"><Pencil size={14} aria-hidden="true" /><span>{t('Rename group')}</span></span>
            </button>
            {customIndex > 0 && (
              <button
                type="button"
                role="menuitem"
                disabled={!prefsReady || prefsSaving}
                className="session-list-context-item"
                onClick={() => { onMoveGroup(customGroup.id, -1); onClose(); }}
              >
                <span className="session-list-context-item-main"><ArrowUp size={14} aria-hidden="true" /><span>{t('Move group up')}</span></span>
              </button>
            )}
            {customIndex >= 0 && customIndex < preferences.groups.length - 1 && (
              <button
                type="button"
                role="menuitem"
                disabled={!prefsReady || prefsSaving}
                className="session-list-context-item"
                onClick={() => { onMoveGroup(customGroup.id, 1); onClose(); }}
              >
                <span className="session-list-context-item-main"><ArrowDown size={14} aria-hidden="true" /><span>{t('Move group down')}</span></span>
              </button>
            )}
            <div className="session-list-context-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              disabled={!prefsReady || prefsSaving}
              className="session-list-context-item is-danger"
              onClick={() => { onClose(); onRemoveGroup(customGroup.id); }}
            >
              <span className="session-list-context-item-main"><Trash2 size={14} aria-hidden="true" /><span>{t('Remove group')}</span></span>
            </button>
          </>
        )}
      </div>,
      document.body,
    );
  }

  // Blank area menu
  return createPortal(
    <div
      ref={menuRef}
      data-font-area="sessions"
      data-hub-context-menu="blank"
      className="cp-context-menu session-list-context-menu workspace-session-hub-menu"
      style={{ left: menu.x, top: menu.y }}
      role="menu"
      aria-label={t('Session list actions')}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={event => handleContextMenuKeyDown(event, onClose)}
    >
      {onCreateSession && (
        <button
          type="button"
          role="menuitem"
          className="session-list-context-item is-primary"
          onClick={() => { onCreateSession(); onClose(); }}
        >
          <span className="session-list-context-item-main"><Plus size={14} aria-hidden="true" /><span>{t('New session')}</span></span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        disabled={!prefsReady || prefsSaving || preferences.groups.length >= 100}
        className="session-list-context-item"
        onClick={() => { onClose(); onCreateGroup(); }}
      >
        <span className="session-list-context-item-main"><FolderPlus size={14} aria-hidden="true" /><span>{t('New group')}</span></span>
      </button>
      {preferences.groups.length > 0 && (
        <>
          <div className="session-list-context-divider" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="session-list-context-item"
            onClick={() => { onToggleFlat(); onClose(); }}
          >
            <span className="session-list-context-item-main"><LayoutList size={14} aria-hidden="true" /><span>{t(flat ? 'Show groups' : 'Flat view')}</span></span>
          </button>
        </>
      )}
      {(sessionActions?.onToggleShowHidden || sessionActions?.onToggleShowArchived) && (
        <>
          <div className="session-list-context-divider" role="separator" />
          {sessionActions.onToggleShowHidden && (
            <button
              type="button"
              role="menuitem"
              className="session-list-context-item"
              onClick={() => { sessionActions.onToggleShowHidden?.(); onClose(); }}
            >
              <span className="session-list-context-item-main">
                {sessionActions.showHidden ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                <span>{t(sessionActions.showHidden ? 'Hide hidden' : 'Show hidden')}</span>
              </span>
            </button>
          )}
          {sessionActions.onToggleShowArchived && (
            <button
              type="button"
              role="menuitem"
              className="session-list-context-item"
              onClick={() => { sessionActions.onToggleShowArchived?.(); onClose(); }}
            >
              <span className="session-list-context-item-main">
                {sessionActions.showArchived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />}
                <span>{t(sessionActions.showArchived ? 'Hide archived' : 'Show archived')}</span>
              </span>
            </button>
          )}
        </>
      )}
    </div>,
    document.body,
  );
}

export default function WorkspaceSessionHub({
  scope,
  cardId,
  cardConfig,
  onCardConfigChange,
  sessions,
  completedSessionKeys,
  initialSessionKey,
  visible = true,
  active = false,
  renderPane,
  onOpenStandalone,
  onCreateSession,
  onRequestCreateSession,
  onActiveSessionChange,
  sessionActions,
  offline = false,
  lastSyncedAt,
  onRefresh,
}: {
  scope: string;
  cardId: string;
  cardConfig?: Record<string, unknown> | undefined;
  onCardConfigChange?: ((next: SyncedCardConfig) => void) | undefined;
  sessions: readonly SessionSummary[];
  completedSessionKeys?: ReadonlySet<string> | undefined;
  initialSessionKey?: string | undefined;
  visible?: boolean | undefined;
  active?: boolean | undefined;
  renderPane: (session: SessionSummary, options?: { active?: boolean }) => ReactNode;
  onOpenStandalone?: ((session: SessionSummary) => void) | undefined;
  onCreateSession?: ((targetGroupId?: string) => void) | undefined;
  onRequestCreateSession?: ((onCreated: (sessionKey: string) => void) => void) | undefined;
  onActiveSessionChange?: ((sessionKey: string | undefined) => void) | undefined;
  sessionActions?: SessionHubActions | undefined;
  offline?: boolean | undefined;
  lastSyncedAt?: number | undefined;
  onRefresh?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const { value: preferences, ready: prefsReady, saving: prefsSaving, change: changePreferences } = useWorkspacePreferences();
  const federatedBinding = useContext(FederatedBindingContext);
  const storageScope = federatedBinding ? `${scope || 'default'}@${federatedBinding}` : scope;
  const selectedKeyStorage = storageKeyFor(storageScope, cardId, 'selected');
  const collapsedStorage = storageKeyFor(storageScope, cardId, 'sidebar-collapsed');
  const flatStorage = storageKeyFor(storageScope, cardId, 'flat-view');
  const autoScrollStorage = storageKeyFor(storageScope, cardId, 'auto-scroll');
  const virtualModeStorage = storageKeyFor(storageScope, cardId, 'virtual-mode');
  const virtualMembersStorage = storageKeyFor(storageScope, cardId, 'virtual-members');
  const customTitleStorage = storageKeyFor(storageScope, cardId, 'custom-title');
  const syncedConfig = readCardConfig(storageScope, cardId, cardConfig);
  const syncedConfigJson = JSON.stringify(syncedConfig);
  const [customTitle, setCustomTitle] = useState(() => syncedConfig.customTitle ?? readStoredString(customTitleStorage) ?? '');
  useEffect(() => {
    const cfg = readCardConfig(storageScope, cardId, cardConfig);
    setCustomTitle(cfg.customTitle ?? readStoredString(customTitleStorage) ?? '');
  }, [customTitleStorage, syncedConfigJson, storageScope, cardId]);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<HubFilterTab>('all');
  const [connectorFilter, setConnectorFilter] = useState('');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readStoredString(collapsedStorage) === 'true');
  const [flat, setFlat] = useState(() => readStoredString(flatStorage) === 'true');
  const [virtualMode, setVirtualMode] = useState(() => syncedConfig.virtualMode ?? (readStoredString(virtualModeStorage) === 'true'));
  useEffect(() => {
    const cfg = readCardConfig(storageScope, cardId, cardConfig);
    setVirtualMode(cfg.virtualMode ?? (readStoredString(virtualModeStorage) === 'true'));
  }, [virtualModeStorage, syncedConfigJson, storageScope, cardId]);
  const [virtualMembers, setVirtualMembers] = useState<string[]>(() => {
    if (syncedConfig.virtualMembers) return syncedConfig.virtualMembers;
    try {
      const raw = readStoredString(virtualMembersStorage);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    const cfg = readCardConfig(storageScope, cardId, cardConfig);
    if (cfg.virtualMembers) {
      setVirtualMembers(cfg.virtualMembers);
      return;
    }
    try {
      const raw = readStoredString(virtualMembersStorage);
      if (!raw) { setVirtualMembers([]); return; }
      const parsed = JSON.parse(raw);
      setVirtualMembers(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []);
    } catch {
      setVirtualMembers([]);
    }
  }, [virtualMembersStorage, syncedConfigJson, storageScope, cardId]);
  const renameCard = useCallback(() => {
    editText({
      title: t('Rename card'),
      initial: customTitle,
      maxLength: 80,
      allowEmpty: true,
      onSave: async (next: string) => {
        const trimmed = next.trim();
        setCustomTitle(trimmed);
        writeStoredString(customTitleStorage, trimmed);
        writeCardConfig(storageScope, cardId, { customTitle: trimmed, virtualMode, virtualMembers }, syncedConfig, onCardConfigChange);
      },
    });
  }, [customTitle, customTitleStorage, t, storageScope, cardId, virtualMode, virtualMembers, syncedConfigJson, onCardConfigChange]);
  const [virtualPickerOpen, setVirtualPickerOpen] = useState(false);
  const [virtualPickerQuery, setVirtualPickerQuery] = useState('');
  const virtualPickerButtonRef = useRef<HTMLButtonElement | null>(null);
  const [virtualPickerPos, setVirtualPickerPos] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => {
    if (!virtualPickerOpen) return;
    const updatePos = () => {
      const rect = virtualPickerButtonRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = 240;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
      const top = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 280));
      setVirtualPickerPos({ top, left });
    };
    updatePos();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-virtual-picker-popover]') || virtualPickerButtonRef.current?.contains(target)) return;
      setVirtualPickerOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setVirtualPickerOpen(false);
    };
    window.addEventListener('resize', updatePos);
    window.addEventListener('scroll', updatePos, true);
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('scroll', updatePos, true);
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [virtualPickerOpen]);
  const updateVirtualMembers = useCallback((updater: (prev: string[]) => string[]) => {
    const next = updater(virtualMembers);
    setVirtualMembers(next);
    writeStoredString(virtualMembersStorage, JSON.stringify(next));
    writeCardConfig(storageScope, cardId, { customTitle, virtualMode, virtualMembers: next }, syncedConfig, onCardConfigChange);
  }, [virtualMembers, virtualMembersStorage, storageScope, cardId, customTitle, virtualMode, syncedConfigJson, onCardConfigChange]);
  const toggleVirtualMode = useCallback(() => {
    const next = !virtualMode;
    setVirtualMode(next);
    writeStoredString(virtualModeStorage, String(next));
    writeCardConfig(storageScope, cardId, { customTitle, virtualMode: next, virtualMembers }, syncedConfig, onCardConfigChange);
    if (!next) setVirtualPickerOpen(false);
  }, [virtualMode, virtualModeStorage, storageScope, cardId, customTitle, virtualMembers, syncedConfigJson, onCardConfigChange]);
  const [hubAutoScroll, setHubAutoScroll] = useState(() => readStoredString(autoScrollStorage) !== 'false');
  const toggleHubAutoScroll = useCallback(() => {
    setHubAutoScroll(current => {
      const next = !current;
      writeStoredString(autoScrollStorage, String(next));
      return next;
    });
  }, [autoScrollStorage]);
  const hubAutoScrollContext = useMemo(
    () => ({ enabled: hubAutoScroll, toggle: toggleHubAutoScroll }),
    [hubAutoScroll, toggleHubAutoScroll],
  );
  const [selectedKey, setSelectedKey] = useState<string | undefined>(
    () => readStoredString(selectedKeyStorage) ?? initialSessionKey,
  );
  const [contextMenu, setContextMenu] = useState<HubContextMenuState>();
  const [dragOverGroup, setDragOverGroup] = useState<string>();
  const [dragOverItem, setDragOverItem] = useState<{ key: string; after: boolean }>();
  const [dragOverGroupReorder, setDragOverGroupReorder] = useState<string>();
  const [collapsedOverrides, setCollapsedOverrides] = useState<Record<string, boolean>>({});
  const collapsedOverridesRef = useRef(collapsedOverrides);
  collapsedOverridesRef.current = collapsedOverrides;
  const collapseSaveSeqRef = useRef<Record<string, number>>({});
  useEffect(() => {
    setCollapsedOverrides({});
    collapsedOverridesRef.current = {};
    collapseSaveSeqRef.current = {};
  }, [storageScope]);
  const [shareSession, setShareSession] = useState<SessionSummary>();
  const [shareCardOpen, setShareCardOpen] = useState(false);
  const canShowLocalMounted = !federatedBinding && isFederationShareEnabled();
  const [mountedSessions, setMountedSessions] = useState<MountedSession[]>([]);
  const [mountedCollapsed, setMountedCollapsed] = useState(false);
  const [selectedMountedId, setSelectedMountedId] = useState<string>();
  const [mountedTick, setMountedTick] = useState(0);

  useEffect(() => {
    if (!canShowLocalMounted) {
      setMountedSessions([]);
      setSelectedMountedId(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void openMountedSessions(true).then(async client => {
      const items: MountedSession[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 5; i++) {
        const res = await client.directory(signal, cursor, '', false);
        items.push(...res.sessions);
        if (!res.cursor) break;
        cursor = res.cursor;
      }
      return items;
    }).then(items => {
      if (!signal.aborted) setMountedSessions(items);
    }).catch(() => {
      if (!signal.aborted) setMountedSessions([]);
    });
    return () => controller.abort();
  }, [canShowLocalMounted, mountedTick]);

  useEffect(() => {
    if (!canShowLocalMounted) return;
    const onChanged = () => setMountedTick(n => n + 1);
    const onLeft = (event: Event) => {
      const id = (event as CustomEvent).detail?.id;
      if (typeof id === 'string') {
        setMountedSessions(prev => prev.filter(item => item.mountId !== id));
        setSelectedMountedId(prev => prev === id ? undefined : prev);
      }
      setMountedTick(n => n + 1);
    };
    const onMeta = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (typeof detail?.id === 'string' && typeof detail?.title === 'string' && detail.title) {
        setMountedSessions(prev => prev.map(item =>
          item.mountId === detail.id && item.title !== detail.title ? { ...item, title: detail.title } : item,
        ));
      }
    };
    window.addEventListener('aod:mount-changed', onChanged);
    window.addEventListener('aod:mount-left', onLeft);
    window.addEventListener('aod:mounted-meta', onMeta);
    return () => {
      window.removeEventListener('aod:mount-changed', onChanged);
      window.removeEventListener('aod:mount-left', onLeft);
      window.removeEventListener('aod:mounted-meta', onMeta);
    };
  }, [canShowLocalMounted]);

  const filteredMounted = useMemo(() => {
    if (!canShowLocalMounted || filter !== 'all') return [];
    const q = search.trim().toLowerCase();
    if (!q) return mountedSessions;
    return mountedSessions.filter(m =>
      [m.title, m.label, m.publisherLabel, m.runtime].some(v => (v ?? '').toLowerCase().includes(q)),
    );
  }, [canShowLocalMounted, filter, search, mountedSessions]);

  const activeMounted = useMemo(
    () => selectedMountedId ? mountedSessions.find(item => item.mountId === selectedMountedId) : undefined,
    [selectedMountedId, mountedSessions],
  );

  const openMountedOnDesktop = useCallback((mountId: string, label?: string) => {
    window.dispatchEvent(new CustomEvent('aod:open-mounted', { detail: { scope: recoveryScope(), id: mountId, label } }));
  }, []);

  const hideMountedSession = useCallback((mountId: string) => {
    const controller = new AbortController();
    void openMountedSessions(true)
      .then(client => client.visibility(mountId, true, controller.signal))
      .then(() => {
        setMountedSessions(prev => prev.filter(item => item.mountId !== mountId));
        setSelectedMountedId(prev => prev === mountId ? undefined : prev);
        window.dispatchEvent(new CustomEvent('aod:mount-changed', { detail: { epoch: recoveryEpoch() } }));
      })
      .catch(() => undefined);
  }, []);

  const leaveMountedSession = useCallback((mountId: string) => {
    if (!window.confirm(t('Leave this shared chat? You will need a new invitation to rejoin.'))) return;
    const controller = new AbortController();
    void openMountedSessions(true)
      .then(client => client.leave(mountId, controller.signal))
      .then(() => {
        window.dispatchEvent(new CustomEvent('aod:mount-left', { detail: { epoch: recoveryEpoch(), id: mountId } }));
      })
      .catch(() => undefined);
  }, [t]);

  const connectorOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of sessions) {
      const { identity, label } = connectorIdentity(session);
      if (!map.has(identity)) map.set(identity, label);
    }
    return Array.from(map.entries()).map(([id, label]) => ({ id, label }));
  }, [sessions]);
  const activeConnectorFilter = connectorFilter && connectorOptions.some(item => item.id === connectorFilter) ? connectorFilter : '';
  const hasMultipleConnectors = connectorOptions.length > 1;
  const [projects, setProjects] = useState<WorkspaceProject[]>([]);
  const [projectFilter, setProjectFilter] = useState<string>('');
  useEffect(() => {
    const controller = new AbortController();
    void projectsApi.list(controller.signal).then(res => {
      if (!controller.signal.aborted && Array.isArray(res?.projects)) setProjects(res.projects);
    }).catch(() => {});
    return () => controller.abort();
  }, [scope]);

  const filterOptions = useMemo(() => ({
    includeHidden: Boolean(sessionActions?.showHidden),
    includeArchived: Boolean(sessionActions?.showArchived),
    connectionId: activeConnectorFilter || undefined,
    projectId: projectFilter || undefined,
  }), [sessionActions?.showHidden, sessionActions?.showArchived, activeConnectorFilter, projectFilter]);

  const visibleSessions = useMemo(
    () => filterAndSortHubSessions(sessions, search, filter, filterOptions),
    [sessions, search, filter, filterOptions],
  );

  const allActiveSessions = useMemo(
    () => filterAndSortHubSessions(sessions, '', 'all', filterOptions),
    [sessions, filterOptions],
  );

  const groupedSections = useMemo(
    () => buildHubSessionGroups(visibleSessions, preferences, {
      flat,
      filter,
      searching: search.trim().length > 0,
      collapsedOverrides,
      labels: { pinned: t('Pinned sessions'), ungrouped: t('Ungrouped') },
    }),
    [visibleSessions, preferences, flat, filter, search, collapsedOverrides, t],
  );

  const activeSession = useMemo(() => {
    if (selectedKey) {
      const found = sessions.find(item => item.sessionKey === selectedKey);
      if (found) return found;
    }
    return visibleSessions[0] ?? allActiveSessions[0];
  }, [selectedKey, sessions, visibleSessions, allActiveSessions]);

  const hubRootRef = useRef<HTMLElement | null>(null);
  const selectSession = useCallback((key: string) => {
    setSelectedMountedId(undefined);
    setSelectedKey(key);
    writeStoredString(selectedKeyStorage, key);
    const pane = hubRootRef.current?.closest<HTMLElement>('.session-workspace-pane');
    if (pane) {
      delete pane.dataset.composerReading;
      delete pane.dataset.composerCollapsed;
    }
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      && document.activeElement.classList.contains('workspace-session-hub-item')) {
      document.activeElement.blur();
    }
  }, [selectedKeyStorage]);

  const handleCreateSession = useMemo(() => {
    if (onRequestCreateSession) {
      return (targetGroupId?: string) => {
        onRequestCreateSession((createdKey) => {
          setSearch('');
          setFilter('all');
          setConnectorFilter('');
          if (targetGroupId && prefsReady) {
            void changePreferences(current => moveWorkspaceSession(current, createdKey, targetGroupId));
          }
          selectSession(createdKey);
        });
      };
    }
    return onCreateSession;
  }, [onRequestCreateSession, onCreateSession, selectSession, prefsReady, changePreferences]);

  useEffect(() => {
    if (!selectedKey && activeSession) {
      setSelectedKey(activeSession.sessionKey);
    }
  }, [selectedKey, activeSession]);

  // Register the staged session with the global visible-session registry so
  // DesktopSessionPane's startLiveRefresh loop runs initial reads, SSE updates,
  // metadata catchup, and post-send reconciliation instead of treating it hidden.
  useVisibleSessions(visible && activeSession ? [activeSession.sessionKey] : []);

  const onActiveSessionChangeRef = useRef(onActiveSessionChange);
  onActiveSessionChangeRef.current = onActiveSessionChange;

  useEffect(() => {
    onActiveSessionChangeRef.current?.(visible ? activeSession?.sessionKey : undefined);
  }, [visible, activeSession?.sessionKey]);

  useEffect(() => () => {
    onActiveSessionChangeRef.current?.(undefined);
  }, []);

  const toggleSidebar = () => {
    setSidebarCollapsed(prev => {
      const next = !prev;
      writeStoredString(collapsedStorage, String(next));
      return next;
    });
  };

  const toggleFlat = useCallback(() => {
    setFlat(prev => {
      const next = !prev;
      writeStoredString(flatStorage, String(next));
      return next;
    });
  }, [flatStorage]);

  const nameGroup = useCallback((id?: string) => {
    editText({
      title: t(id ? 'Rename group' : 'New group'),
      initial: preferences.groups.find(group => group.id === id)?.name ?? '',
      maxLength: 80,
      onSave: async name => {
        const saved = await changePreferences(current => {
          if (id) {
            const group = current.groups.find(item => item.id === id);
            if (group) group.name = name;
          } else {
            current.groups.push({ id: crypto.randomUUID(), name });
          }
          return current;
        });
        if (!saved) throw new Error(t('Could not save. Close this dialog and reload preferences.'));
      },
    });
  }, [preferences.groups, changePreferences, t]);

  const toggleGroupCollapsed = useCallback((groupKind: 'custom' | 'ungrouped', groupId?: string) => {
    const overrideKey = hubGroupOverrideKey(groupKind, groupId);
    if (!overrideKey) return;
    const persistedCollapsed = groupKind === 'ungrouped'
      ? Boolean(preferences.ungroupedCollapsed)
      : Boolean(preferences.groups.find(item => item.id === groupId)?.collapsed);
    const currentCollapsed = overrideKey in collapsedOverridesRef.current
      ? Boolean(collapsedOverridesRef.current[overrideKey])
      : persistedCollapsed;
    const nextCollapsed = !currentCollapsed;
    const nextOverrides = { ...collapsedOverridesRef.current, [overrideKey]: nextCollapsed };
    collapsedOverridesRef.current = nextOverrides;
    setCollapsedOverrides(nextOverrides);
    const seq = (collapseSaveSeqRef.current[overrideKey] ?? 0) + 1;
    collapseSaveSeqRef.current[overrideKey] = seq;
    if (!prefsReady || prefsSaving) return;
    void changePreferences(current => {
      if (groupKind === 'ungrouped') {
        current.ungroupedCollapsed = nextCollapsed;
      } else if (groupId) {
        const group = current.groups.find(item => item.id === groupId);
        if (group) group.collapsed = nextCollapsed;
      }
      return current;
    }).then(saved => {
      if (!saved || collapseSaveSeqRef.current[overrideKey] !== seq) return;
      setCollapsedOverrides(prev => {
        if (!(overrideKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[overrideKey];
        collapsedOverridesRef.current = copy;
        return copy;
      });
    });
  }, [preferences.ungroupedCollapsed, preferences.groups, prefsReady, prefsSaving, changePreferences]);

  const moveGroupByDelta = useCallback((groupId: string, delta: -1 | 1) => {
    void changePreferences(current => {
      const idx = current.groups.findIndex(item => item.id === groupId);
      if (idx < 0) return current;
      const targetIndex = idx + delta;
      if (targetIndex < 0 || targetIndex >= current.groups.length) return current;
      const beforeId = delta < 0 ? current.groups[targetIndex]?.id : current.groups[targetIndex + 1]?.id;
      return moveWorkspaceGroup(current, groupId, beforeId);
    });
  }, [changePreferences]);

  const removeGroupWithConfirm = useCallback((groupId: string) => {
    const group = preferences.groups.find(item => item.id === groupId);
    if (!group) return;
    void confirmAction({
      title: t('Remove this group?'),
      description: t('Sessions stay available under Ungrouped.'),
      confirmLabel: t('Remove group'),
    }).then(confirmed => {
      if (confirmed) void changePreferences(current => removeWorkspaceGroup(current, groupId));
    });
  }, [preferences.groups, changePreferences, t]);

  const handleSidebarContextMenu = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target;
    if (target instanceof Element && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const mountedEl = target instanceof Element ? target.closest('[data-hub-mounted-id]') : null;
    const mountId = mountedEl?.getAttribute('data-hub-mounted-id');
    if (mountId) {
      const mLabel = mountedEl?.getAttribute('data-hub-mounted-label') || undefined;
      setContextMenu({ kind: 'mounted', mountId, label: mLabel, x: event.clientX, y: event.clientY });
      return;
    }
    const resolved = resolveHubContextTarget(target instanceof Element ? target : null);
    if (resolved.kind === 'session') {
      setContextMenu({ kind: 'session', sessionKey: resolved.sessionKey, x: event.clientX, y: event.clientY });
    } else if (resolved.kind === 'group') {
      setContextMenu({ kind: 'group', groupId: resolved.groupId, groupKind: resolved.groupKind, x: event.clientX, y: event.clientY });
    } else {
      setContextMenu({ kind: 'blank', x: event.clientX, y: event.clientY });
    }
  }, []);

  const handleDropOnGroup = useCallback((event: ReactDragEvent<HTMLElement>, groupId?: string, beforeKey?: string) => {
    endSessionCardDrag();
    setDragOverGroup(undefined);
    setDragOverItem(undefined);
    setDragOverGroupReorder(undefined);
    if (!prefsReady || prefsSaving) return;
    if (event.dataTransfer.types.includes(groupDragType)) {
      const draggedGroupId = event.dataTransfer.getData(groupDragType);
      if (draggedGroupId && groupId && draggedGroupId !== groupId) {
        event.preventDefault();
        event.stopPropagation();
        void changePreferences(current => moveWorkspaceGroup(current, draggedGroupId, groupId));
      }
      return;
    }
    if (!event.dataTransfer.types.includes(dragType)) return;
    const key = event.dataTransfer.getData(dragType);
    if (!key || key === beforeKey || !sessions.some(session => session.sessionKey === key)) return;
    event.preventDefault();
    event.stopPropagation();
    void changePreferences(current => {
      visibleSessions.forEach((session, order) => {
        const style = current.sessions[session.sessionKey] ??= {};
        style.order ??= order;
      });
      return moveWorkspaceSession(current, key, groupId, beforeKey);
    });
  }, [prefsReady, prefsSaving, sessions, visibleSessions, changePreferences]);

  const runningCount = useMemo(
    () => allActiveSessions.filter(s => effectiveSessionStatus(s) === 'running' || hasQueueBlockingRun(s)).length,
    [allActiveSessions],
  );

  const cardShareTargets = useMemo(() => {
    if (virtualMode) {
      const members: SessionSummary[] = [];
      for (const memberKey of virtualMembers) {
        if (memberKey.startsWith('mount:')) continue;
        const found = sessions.find(item => item.sessionKey === memberKey);
        if (found) members.push(found);
      }
      return members.slice(0, 32);
    }
    return (visibleSessions.length > 0 ? visibleSessions : allActiveSessions).slice(0, 32);
  }, [virtualMode, virtualMembers, sessions, visibleSessions, allActiveSessions]);

  const defaultCardTitle = activeMounted
    ? `${t('Multi-session switcher')} · ${activeMounted.title ?? activeMounted.label ?? activeMounted.mountId.slice(0, 8)}`
    : activeSession
      ? `${t('Multi-session switcher')} · ${displayTitle(activeSession)}`
      : t('Multi-session switcher');
  const cardTitle = customTitle || defaultCardTitle;

  const renderSessionItem = (session: SessionSummary, groupId?: string, orderedGroupSessions?: readonly SessionSummary[], itemIndex = -1) => {
    const status = effectiveSessionStatus(session);
    const isRunning = status === 'running' || hasQueueBlockingRun(session);
    const isWaiting = status === 'waiting';
    const isFailed = status === 'failed';
    const isUnread = Boolean(completedSessionKeys?.has(session.sessionKey));
    const isActive = !activeMounted && activeSession?.sessionKey === session.sessionKey;
    const runtimeLabel = session.sessionRef?.runtimeId || session.agentId || session.source || t('Session');
    const stylePref = preferences.sessions[session.sessionKey];
    const customColor = stylePref?.color;
    const customIcon = stylePref?.icon;
    const visualStatus = isRunning ? 'running' : isWaiting ? 'waiting' : isFailed ? 'failed' : isUnread ? 'unread' : status;
    const dropIndicatorClass = dragOverItem?.key === session.sessionKey
      ? (dragOverItem.after ? ' is-drop-after' : ' is-drop-before')
      : '';
    return (
      <button
        key={session.sessionKey}
        type="button"
        role="option"
        aria-selected={isActive}
        data-hub-session-key={session.sessionKey}
        draggable={prefsReady && !prefsSaving}
        onDragStart={event => {
          event.dataTransfer.setData(dragType, session.sessionKey);
          event.dataTransfer.effectAllowed = 'move';
          beginSessionCardDrag(session.sessionKey);
        }}
        onDragEnd={() => { endSessionCardDrag(); setDragOverGroup(undefined); setDragOverItem(undefined); setDragOverGroupReorder(undefined); }}
        onDragOver={event => {
          if (prefsReady && !prefsSaving && event.dataTransfer.types.includes(dragType)) {
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = 'move';
            const rect = event.currentTarget.getBoundingClientRect();
            const after = event.clientY > rect.top + rect.height / 2;
            setDragOverItem(prev => prev?.key === session.sessionKey && prev.after === after ? prev : { key: session.sessionKey, after });
          }
        }}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDragOverItem(prev => prev?.key === session.sessionKey ? undefined : prev);
          }
        }}
        onDrop={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          const after = event.clientY > rect.top + rect.height / 2;
          const nextBeforeKey = after && orderedGroupSessions && itemIndex >= 0
            ? orderedGroupSessions[itemIndex + 1]?.sessionKey
            : after
              ? undefined
              : session.sessionKey;
          handleDropOnGroup(event, groupId, nextBeforeKey);
        }}
        className={`workspace-session-hub-item${isActive ? ' is-active' : ''}${session.hidden || session.archived ? ' is-muted' : ''}${dropIndicatorClass}`}
        style={customColor ? { borderLeftColor: customColor, borderLeftWidth: 3 } : undefined}
        onClick={() => selectSession(session.sessionKey)}
      >
        <span
          className="workspace-session-hub-avatar"
          style={customColor ? { backgroundColor: `${customColor}20`, color: customColor } : undefined}
          aria-hidden="true"
        >
          <SessionAvatarIcon icon={customIcon} color={customColor} size={14} />
          {isRunning ? <span className="workspace-session-hub-dot is-running" />
            : isWaiting ? <span className="workspace-session-hub-dot is-waiting" />
              : isFailed ? <span className="workspace-session-hub-dot is-failed" />
                : isUnread ? <span className="workspace-session-hub-dot is-unread" /> : null}
        </span>
        <span className="workspace-session-hub-item-body">
          <span className="workspace-session-hub-item-top">
            <strong className="workspace-session-hub-item-title">
              {session.pinned && <Pin size={10} className="workspace-session-hub-pin" aria-hidden="true" />}
              <span>{displayTitle(session)}</span>
            </strong>
            <time>{formatAgo(session.lastActiveAt)}</time>
          </span>
          <span className="workspace-session-hub-item-sub">
            <span className="workspace-session-hub-status" data-status={visualStatus}>
              {isRunning ? t('Running') : isWaiting ? t('Waiting') : isUnread ? t('Updated') : sessionStatusLabel(status)}
            </span>
            <span className="workspace-session-hub-runtime">{runtimeLabel}</span>
            {session.hidden && <span className="workspace-session-hub-flag is-hidden">{t('hidden')}</span>}
            {session.archived && <span className="workspace-session-hub-flag is-archived">{t('archived')}</span>}
            {hasMultipleConnectors && <span className="workspace-session-hub-connector-tail"><ConnectorMark session={session} compact /></span>}
          </span>
        </span>
      </button>
    );
  };

  return (
    <section
      ref={hubRootRef}
      className="workspace-session-hub"
      data-session-hub-card
      data-sidebar-collapsed={sidebarCollapsed || undefined}
      aria-label={t('Multi-session switcher')}
    >
      <ResourceTitle>{cardTitle}</ResourceTitle>
      <ResourceToolbar>
        <ResourceAction
          label={t(sidebarCollapsed ? 'Show session list' : 'Hide session list')}
          aria-pressed={!sidebarCollapsed}
          onClick={toggleSidebar}
        >
          {sidebarCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
        </ResourceAction>
        <ResourceAction
          label={t('Virtual session group')}
          aria-pressed={virtualMode}
          onClick={toggleVirtualMode}
        >
          <Layers size={14} />
        </ResourceAction>
        <ResourceAction
          label={t('Rename card')}
          onClick={renameCard}
        >
          <Pencil size={13} />
        </ResourceAction>
        {handleCreateSession && (
          <ResourceAction label={t('New session')} onClick={() => handleCreateSession()}>
            <Plus size={15} />
          </ResourceAction>
        )}
        <ResourceAction
          label={t('New group')}
          disabled={!prefsReady || prefsSaving || preferences.groups.length >= 100}
          onClick={() => nameGroup()}
        >
          <FolderPlus size={14} />
        </ResourceAction>
        {canShowLocalMounted && cardShareTargets.length > 0 && (
          <ResourceAction
            label={t('Share to Hub')}
            onClick={() => setShareCardOpen(true)}
          >
            <Share2 size={14} />
          </ResourceAction>
        )}
        {activeSession && onOpenStandalone && (
          <ResourceAction
            label={t('Pop out to standalone card')}
            onClick={() => onOpenStandalone(activeSession)}
          >
            <ExternalLink size={14} />
          </ResourceAction>
        )}
      </ResourceToolbar>

      <div className="workspace-session-hub-body">
        {!sidebarCollapsed && virtualMode && (
          <aside
            className="workspace-session-hub-list"
            aria-label={t('Virtual session group')}
            onContextMenuCapture={handleSidebarContextMenu}
          >
            <div className="flex items-center justify-between gap-2 border-b border-slate-200/70 px-2.5 py-1.5 text-xs dark:border-slate-700/70">
              <span className="truncate font-semibold text-slate-700 dark:text-slate-200">
                {t('Virtual session group')} ({virtualMembers.length})
              </span>
              <button
                ref={virtualPickerButtonRef}
                type="button"
                aria-label={t('Add')}
                title={t('Add')}
                onClick={() => setVirtualPickerOpen(v => !v)}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-dashed border-slate-300 text-slate-500 hover:border-blue-400 hover:text-blue-600 dark:border-slate-600 dark:text-slate-400 dark:hover:border-blue-400 dark:hover:text-blue-300"
              >
                <Plus size={12} aria-hidden="true" />
              </button>
            </div>
            <div className="workspace-session-hub-items" role="listbox" aria-label={t('Virtual session group')}>
              {virtualMembers.length === 0 ? (
                <p className="workspace-session-hub-empty-list">{t('No matching sessions')}</p>
              ) : (
                virtualMembers.map(memberKey => {
                  const isMount = memberKey.startsWith('mount:');
                  const mountId = isMount ? memberKey.slice('mount:'.length) : undefined;
                  const mounted = mountId ? mountedSessions.find(m => m.mountId === mountId) : undefined;
                  const member = !isMount ? sessions.find(s => s.sessionKey === memberKey) : undefined;
                  const isSelected = isMount && activeMounted?.mountId === mountId;
                  const mountedLabel = mounted?.title ?? mounted?.label ?? mountId?.slice(0, 8) ?? memberKey;
                  return (
                    <div key={memberKey} className="group relative">
                      {member ? (
                        renderSessionItem(member)
                      ) : isMount ? (
                        <button
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          data-hub-mounted-id={mountId}
                          data-hub-mounted-label={mountedLabel}
                          className={`workspace-session-hub-item${isSelected ? ' is-active' : ''}`}
                          onClick={() => { if (mountId) setSelectedMountedId(mountId); }}
                        >
                          <span className="workspace-session-hub-item-body">
                            <span className="workspace-session-hub-item-top">
                              <strong className="workspace-session-hub-item-title flex items-center gap-1.5">
                                <Share2 size={11} className="shrink-0 text-blue-500" aria-hidden="true" />
                                <span className="truncate">{mountedLabel}</span>
                              </strong>
                            </span>
                            {mounted?.publisherLabel && (
                              <span className="workspace-session-hub-item-sub">
                                <span className="truncate">{t('From {source}', { source: mounted.publisherLabel })}</span>
                              </span>
                            )}
                          </span>
                        </button>
                      ) : (
                        <div className="workspace-session-hub-item opacity-60">
                          <span className="workspace-session-hub-item-body">
                            <span className="workspace-session-hub-item-top">
                              <strong className="workspace-session-hub-item-title">{memberKey.slice(-8)}</strong>
                            </span>
                          </span>
                        </div>
                      )}
                      <button
                        type="button"
                        aria-label={t('Remove')}
                        title={t('Remove')}
                        className="absolute right-1.5 top-1.5 z-10 rounded p-0.5 text-slate-400 opacity-0 transition-opacity hover:bg-slate-200/80 hover:text-slate-700 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                        onClick={event => {
                          event.stopPropagation();
                          updateVirtualMembers(prev => prev.filter(k => k !== memberKey));
                        }}
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
            {virtualPickerOpen && virtualPickerPos && typeof document !== 'undefined' && createPortal(
              <div
                data-virtual-picker-popover
                style={{ top: virtualPickerPos.top, left: virtualPickerPos.left }}
                className="fixed z-50 w-60 rounded-lg border border-slate-200 bg-white p-1.5 text-xs shadow-xl dark:border-slate-700 dark:bg-slate-900"
              >
                <input
                  type="text"
                  name="virtual-session-search"
                  value={virtualPickerQuery}
                  onChange={e => setVirtualPickerQuery(e.target.value)}
                  placeholder={t('Search sessions')}
                  className="mb-1 h-7 w-full rounded-md border border-slate-200 bg-slate-50 px-2 text-xs outline-none focus:border-blue-400 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <div className="max-h-48 space-y-0.5 overflow-y-auto">
                  {(() => {
                    const q = virtualPickerQuery.trim().toLowerCase();
                    const filtered = sessions.filter(s => {
                      if (!q) return true;
                      return displayTitle(s).toLowerCase().includes(q) || s.sessionKey.toLowerCase().includes(q);
                    });
                    return (
                      <>
                        {filtered.slice(0, 30).map(s => {
                          const checked = virtualMembers.includes(s.sessionKey);
                          return (
                            <label
                              key={s.sessionKey}
                              className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              <input
                                type="checkbox"
                                name={`virtual-member-${s.sessionKey}`}
                                checked={checked}
                                onChange={() => {
                                  updateVirtualMembers(prev =>
                                    prev.includes(s.sessionKey) ? prev.filter(k => k !== s.sessionKey) : [...prev, s.sessionKey],
                                  );
                                  if (!checked) {
                                    setSelectedMountedId(undefined);
                                    setSelectedKey(s.sessionKey);
                                    writeStoredString(selectedKeyStorage, s.sessionKey);
                                  }
                                }}
                              />
                              <span className="truncate">{displayTitle(s)}</span>
                            </label>
                          );
                        })}
                        {filtered.length > 30 && (
                          <p className="px-1.5 py-1 text-[10px] text-slate-400 dark:text-slate-500">
                            {t('Showing first 30 matches; type to search more.')}
                          </p>
                        )}
                      </>
                    );
                  })()}
                  {canShowLocalMounted && mountedSessions
                    .filter(m => {
                      const q = virtualPickerQuery.trim().toLowerCase();
                      if (!q) return true;
                      return (m.title ?? m.label ?? '').toLowerCase().includes(q)
                        || (m.publisherLabel ?? '').toLowerCase().includes(q)
                        || m.mountId.toLowerCase().includes(q);
                    })
                    .slice(0, 20)
                    .map(m => {
                      const key = `mount:${m.mountId}`;
                      const checked = virtualMembers.includes(key);
                      return (
                        <label
                          key={key}
                          className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          <input
                            type="checkbox"
                            name={`virtual-mount-${m.mountId}`}
                            checked={checked}
                            onChange={() => {
                              updateVirtualMembers(prev =>
                                prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key],
                              );
                              if (!checked) setSelectedMountedId(m.mountId);
                            }}
                          />
                          <Share2 size={11} className="shrink-0 text-blue-500" aria-hidden="true" />
                          <span className="truncate">{m.title ?? m.label ?? m.mountId.slice(0, 8)}</span>
                        </label>
                      );
                    })}
                </div>
              </div>,
              document.body,
            )}
          </aside>
        )}
        {!sidebarCollapsed && !virtualMode && (
          <aside
            className="workspace-session-hub-list"
            aria-label={t('Sessions')}
            onContextMenuCapture={handleSidebarContextMenu}
          >
            <div className="workspace-session-hub-search">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                name={`session-hub-search-${cardId}`}
                aria-label={t('Search sessions')}
                placeholder={t('Search sessions')}
                value={search}
                onChange={event => setSearch(event.target.value)}
              />
            </div>

            <div className="workspace-session-hub-filters" role="group" aria-label={t('Filter sessions')}>
              <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
                <span>{t('All')}</span>
                <span className="workspace-session-hub-count">{allActiveSessions.length + (canShowLocalMounted ? mountedSessions.length : 0)}</span>
              </button>
              <button type="button" aria-pressed={filter === 'running'} onClick={() => setFilter('running')}>
                <span>{t('Running')}</span>
                {runningCount > 0 && <span className="workspace-session-hub-count is-running">{runningCount}</span>}
              </button>
              <button type="button" aria-pressed={filter === 'pinned'} onClick={() => setFilter('pinned')}>
                <span>{t('Pinned')}</span>
              </button>
            </div>
            {hasMultipleConnectors && (
              <div className="workspace-session-hub-connector-filter">
                <select
                  name={`session-hub-connector-${cardId}`}
                  aria-label={t('Target environment')}
                  value={activeConnectorFilter}
                  onChange={event => setConnectorFilter(event.target.value)}
                >
                  <option value="">{t('All environments')}</option>
                  {connectorOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
                </select>
              </div>
            )}
            {projects.length > 0 && (
              <div className="workspace-session-hub-connector-filter">
                <ProjectSelector
                  mode="filter"
                  projects={projects}
                  value={projectFilter ? { projectId: projectFilter } : {}}
                  onChange={next => setProjectFilter(next.projectId ?? '')}
                />
              </div>
            )}

            {offline && (
              <div
                role="status"
                title={lastSyncedAt ? new Date(lastSyncedAt).toLocaleTimeString() : undefined}
                className="mx-2 mb-1.5 flex items-center gap-1.5 rounded-lg border border-amber-200/80 bg-amber-50/90 px-2 py-1 text-[11px] font-medium text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/50 dark:text-amber-200"
              >
                <WifiOff size={12} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{t('Offline · showing cached snapshot')}</span>
                {onRefresh && (
                  <button
                    type="button"
                    onClick={onRefresh}
                    aria-label={t('Refresh')}
                    title={t('Refresh')}
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-amber-200/60 dark:hover:bg-amber-900/60"
                  >
                    <RefreshCcw size={11} aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
            <WorkspacePreferenceNotice />
            <div className="workspace-session-hub-items" role="listbox" aria-label={t('Sessions')}>
              {visibleSessions.length === 0 && groupedSections.length === 0 && filteredMounted.length === 0 ? (
                <p className="workspace-session-hub-empty-list">{t('No matching sessions')}</p>
              ) : groupedSections.length > 0 ? (
                groupedSections.map(section => {
                  const isDropTarget = dragOverGroup === section.id;
                  const isGroupReorderTarget = Boolean(section.groupId && dragOverGroupReorder === section.groupId);
                  const canToggle = section.kind === 'custom' || section.kind === 'ungrouped';
                  return (
                    <div
                      key={section.id}
                      className={`workspace-session-hub-group${isDropTarget ? ' is-drop-target' : ''}${isGroupReorderTarget ? ' is-group-drop-before' : ''}`}
                      onDragOver={event => {
                        if (section.kind === 'pinned' || !prefsReady || prefsSaving) return;
                        if (section.kind === 'custom' && event.dataTransfer.types.includes(groupDragType)) {
                          event.preventDefault();
                          event.dataTransfer.dropEffect = 'move';
                          setDragOverGroupReorder(section.groupId);
                          return;
                        }
                        if (!event.dataTransfer.types.includes(dragType)) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = 'move';
                        setDragOverGroup(section.id);
                      }}
                      onDragLeave={event => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                          setDragOverGroup(current => (current === section.id ? undefined : current));
                          setDragOverGroupReorder(current => (current === section.groupId ? undefined : current));
                        }
                      }}
                      onDrop={event => {
                        if (section.kind === 'pinned') return;
                        handleDropOnGroup(event, section.groupId);
                      }}
                    >
                      <div
                        className="flex min-w-0 items-center gap-0.5"
                        draggable={section.kind === 'custom' && Boolean(section.groupId) && prefsReady && !prefsSaving}
                        onDragStart={event => {
                          if (section.kind === 'custom' && section.groupId) {
                            event.stopPropagation();
                            event.dataTransfer.setData(groupDragType, section.groupId);
                            event.dataTransfer.effectAllowed = 'move';
                          }
                        }}
                        onDragEnd={() => { setDragOverGroupReorder(undefined); setDragOverGroup(undefined); setDragOverItem(undefined); }}
                      >
                        <button
                          type="button"
                          className="workspace-session-hub-group-head min-w-0 flex-1"
                          data-hub-group-id={section.groupId ?? section.id}
                          data-hub-group-kind={section.kind}
                          aria-expanded={!section.collapsed}
                          onClick={() => {
                            if (canToggle) toggleGroupCollapsed(section.kind === 'custom' ? 'custom' : 'ungrouped', section.groupId);
                          }}
                        >
                          <span className="workspace-session-hub-group-chevron" aria-hidden="true">
                            {section.collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                          </span>
                          <span className="workspace-session-hub-group-name">{section.name}</span>
                          <span className="workspace-session-hub-count">{section.sessions.length}</span>
                        </button>
                        {section.kind === 'custom' && section.groupId && handleCreateSession && (
                          <button
                            type="button"
                            className="mr-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-slate-700/70 dark:hover:text-slate-100"
                            aria-label={t('New session in group')}
                            title={t('New session in group')}
                            onClick={event => {
                              event.stopPropagation();
                              handleCreateSession(section.groupId);
                            }}
                          >
                            <Plus size={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      {!section.collapsed && (
                        <div className="workspace-session-hub-group-items">
                          {section.sessions.length === 0 ? (
                            <p className="workspace-session-hub-empty-group">{t('Empty group')}</p>
                          ) : (
                            section.sessions.map((session, idx) => renderSessionItem(session, section.groupId, section.sessions, idx))
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              ) : (
                visibleSessions.map((session, idx) => renderSessionItem(session, undefined, visibleSessions, idx))
              )}
              {filteredMounted.length > 0 && (
                <div className="workspace-session-hub-group" data-hub-mounted-group>
                  <button
                    type="button"
                    className="workspace-session-hub-group-head"
                    aria-expanded={!mountedCollapsed}
                    onClick={() => setMountedCollapsed(v => !v)}
                  >
                    <span className="workspace-session-hub-group-chevron" aria-hidden="true">
                      {mountedCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                    </span>
                    <span className="workspace-session-hub-group-name">{t('Shared sessions')}</span>
                    <span className="workspace-session-hub-count">{filteredMounted.length}</span>
                  </button>
                  {!mountedCollapsed && (
                    <div className="workspace-session-hub-group-items">
                      {filteredMounted.map(item => {
                        const title = item.title ?? item.label ?? t('Shared chat {id}', { id: item.mountId.slice(0, 8) });
                        const isActive = activeMounted?.mountId === item.mountId;
                        return (
                          <button
                            key={item.mountId}
                            type="button"
                            role="option"
                            aria-selected={isActive}
                            data-hub-mounted-id={item.mountId}
                            data-hub-mounted-label={title}
                            className={`workspace-session-hub-item${isActive ? ' is-active' : ''}`}
                            onClick={() => setSelectedMountedId(item.mountId)}
                          >
                            <span className="workspace-session-hub-avatar" aria-hidden="true">
                              <Share2 size={13} />
                            </span>
                            <span className="workspace-session-hub-item-body">
                              <span className="workspace-session-hub-item-top">
                                <strong className="workspace-session-hub-item-title">
                                  <span>{title}</span>
                                </strong>
                              </span>
                              <span className="workspace-session-hub-item-sub">
                                {item.runtime && <span className="workspace-session-hub-runtime">{item.runtime}</span>}
                                {item.publisherLabel && <span className="truncate">{t('From {source}', { source: item.publisherLabel })}</span>}
                                {item.collaborationEnabled && (
                                  <span className="workspace-session-hub-status" data-status="idle">{t('Collaborating')}</span>
                                )}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </aside>
        )}

        <SessionHubAutoScrollContext.Provider value={hubAutoScrollContext}>
        <div className="workspace-session-hub-stage" data-session-key={activeMounted ? undefined : activeSession?.sessionKey}>
          {activeMounted ? (
            <PaneToolbarScope key={activeMounted.mountId}>
              {(slot, statusSlot) => (
                <>
                  <div className="workspace-session-hub-stage-bar">
                    <div className="workspace-session-hub-stage-title">
                      <Share2 size={13} aria-hidden="true" />
                      <h2 className="truncate text-sm font-bold leading-snug">
                        {activeMounted.title ?? activeMounted.label ?? t('Shared chat {id}', { id: activeMounted.mountId.slice(0, 8) })}
                      </h2>
                      {activeMounted.publisherLabel && (
                        <span className="workspace-session-hub-stage-runtime">
                          {t('From {source}', { source: activeMounted.publisherLabel })}
                        </span>
                      )}
                    </div>
                    <CaptionOverflow captionSelector=".workspace-session-hub-stage-bar" titleSelector=".workspace-session-hub-stage-title">
                      {statusSlot}
                      {slot}
                      <CaptionIconButton
                        priority={10}
                        label={t('Open on my desktop')}
                        onClick={() => openMountedOnDesktop(activeMounted.mountId, activeMounted.title ?? activeMounted.label)}
                      >
                        <ExternalLink size={13} aria-hidden="true" />
                      </CaptionIconButton>
                    </CaptionOverflow>
                  </div>
                  <div className="workspace-session-hub-stage-body">
                    <Transcript key={activeMounted.mountId} id={activeMounted.mountId} desktop />
                  </div>
                </>
              )}
            </PaneToolbarScope>
          ) : activeSession ? (
            <PaneToolbarScope key={activeSession.sessionKey}>
              {(slot, statusSlot, titleSlot) => (
                <>
                  <div className="workspace-session-hub-stage-bar">
                    <div className="workspace-session-hub-stage-title">
                      {preferences.sessions[activeSession.sessionKey]?.icon ? (
                        <SessionAvatarIcon
                          icon={preferences.sessions[activeSession.sessionKey]?.icon}
                          color={preferences.sessions[activeSession.sessionKey]?.color}
                          size={14}
                          className="shrink-0"
                        />
                      ) : null}
                      {titleSlot}
                      <span className="workspace-session-hub-stage-runtime">
                        {activeSession.sessionRef?.runtimeId || activeSession.agentId || activeSession.source || t('Session')}
                      </span>
                      <span className="workspace-session-hub-stage-connector">
                        <ConnectorMark session={activeSession} compact />
                      </span>
                    </div>
                    <CaptionOverflow captionSelector=".workspace-session-hub-stage-bar" titleSelector=".workspace-session-hub-stage-title">
                      {statusSlot}
                      {slot}
                    </CaptionOverflow>
                  </div>
                  <div className="workspace-session-hub-stage-body">
                    <HubSessionStage session={activeSession} active={Boolean(visible && active)} renderPane={renderPane} />
                  </div>
                </>
              )}
            </PaneToolbarScope>
          ) : (
            <div className="workspace-session-hub-empty-stage">
              <MessageSquare size={28} aria-hidden="true" />
              <strong>{t('No session selected')}</strong>
              <p>{t('Select a session on the left list to chat.')}</p>
            </div>
          )}
        </div>
        </SessionHubAutoScrollContext.Provider>
      </div>

      {contextMenu && (
        <HubContextMenu
          menu={contextMenu}
          sessions={sessions}
          flat={flat}
          collapsedOverrides={collapsedOverrides}
          onToggleFlat={toggleFlat}
          onCreateSession={handleCreateSession}
          onCreateGroup={() => nameGroup()}
          onRenameGroup={groupId => nameGroup(groupId)}
          onToggleGroupCollapsed={toggleGroupCollapsed}
          onMoveGroup={moveGroupByDelta}
          onRemoveGroup={removeGroupWithConfirm}
          onOpenStandalone={onOpenStandalone}
          onShareSession={session => setShareSession(session)}
          onMountedOpenDesktop={openMountedOnDesktop}
          onMountedHide={hideMountedSession}
          onMountedLeave={leaveMountedSession}
          sessionActions={sessionActions}
          onClose={() => setContextMenu(undefined)}
        />
      )}
      {shareSession && (
        <QuickShareSessionDialog
          key={`${recoveryScope()}:${shareSession.sessionKey}`}
          session={shareSession}
          onClose={() => setShareSession(undefined)}
        />
      )}
      {shareCardOpen && cardShareTargets.length > 0 && (
        <QuickShareSessionDialog
          key={`${recoveryScope()}:card:${cardId}:${cardShareTargets.length}`}
          sessions={cardShareTargets}
          subtitle={cardTitle}
          onClose={() => setShareCardOpen(false)}
        />
      )}
    </section>
  );
}
