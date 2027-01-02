import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  Bot,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Eye,
  EyeOff,
  Pencil,
  Pin,
  PinOff,
  RefreshCcw,
  ScrollText,
  Search,
  Share2,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { displayTitle } from '../lib/session-utils';
import { handleContextMenuKeyDown, useContextMenuPosition } from '../lib/context-menu-position';
import { useCodePreviewCollapse } from '../lib/code-preview-collapse';
import {
  TOOL_CHAIN_VERBOSITY_OPTIONS,
  useSessionToolChainVerbosity,
} from '../lib/tool-chain-verbosity';
import { SessionOrganizationActions } from './SessionOrganization';
import { useWorkspacePreferences } from './WorkspacePreferences';
import { SessionAvatarIcon } from './SessionAvatarIcon';
import type { SessionAreaContextMenuProps } from './SessionAreaContextMenu';

export function SessionAreaContextMenuPanel({
  containerRef,
  session,
  point,
  onClose,
  onOpenModel,
  onOpenSearch,
  onCompact,
  compactDisabled = false,
  onRefresh,
  onRename,
  onShare,
  onPinChange,
  onHideChange,
  onArchiveChange,
  onDelete,
  deleteDisabled = false,
  autoScrollEnabled,
  onToggleAutoScroll,
  showOrganization = true,
}: SessionAreaContextMenuProps & { point: { x: number; y: number }; onClose: () => void }) {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const { collapsed: codeCollapsed, toggleAll: toggleCodeCollapse } = useCodePreviewCollapse();
  const [toolVerbosity, setToolVerbosity] = useSessionToolChainVerbosity(session.sessionKey);
  const { value: prefs, ready: prefsReady } = useWorkspacePreferences();
  const style = prefs.sessions[session.sessionKey];

  useContextMenuPosition(true, point, menuRef, { autoFocus: true });

  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) return;
      onClose();
    };
    const closeEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', closeOutside, true);
    window.addEventListener('keydown', closeEsc, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('agentopsdeck:auth-required', onClose);
    return () => {
      document.removeEventListener('pointerdown', closeOutside, true);
      window.removeEventListener('keydown', closeEsc, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('agentopsdeck:auth-required', onClose);
    };
  }, [onClose]);

  const isPinned = Boolean(session.pinned);
  const isHidden = Boolean(session.hidden);
  const isArchived = Boolean(session.archived);

  const handleToggleCodeCollapse = () => {
    containerRef.current?.querySelectorAll<HTMLElement>('.message-selection-surface').forEach(surface => {
      surface.dispatchEvent(new CustomEvent('agentopsdeck:preserve-scroll-anchor', { detail: { durationMs: 360 } }));
    });
    toggleCodeCollapse();
    onClose();
  };

  return createPortal(
    <div
      ref={menuRef}
      data-font-area="sessions"
      data-session-area-context-menu={session.sessionKey}
      className="cp-context-menu session-list-context-menu workspace-session-hub-menu"
      style={{ left: point.x, top: point.y }}
      role="menu"
      aria-label={t('Session actions')}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={event => handleContextMenuKeyDown(event, onClose)}
    >
      <div className="session-list-context-head">
        <span className="session-list-context-head-icon" aria-hidden="true">
          <SessionAvatarIcon icon={style?.icon} color={style?.color} size={14} />
        </span>
        <div className="session-list-context-head-text">
          <strong>{displayTitle(session)}</strong>
          <small>{session.agentId ?? session.sessionRef?.runtimeId ?? session.model ?? t('Session')}</small>
        </div>
      </div>

      {onOpenModel && (
        <button type="button" role="menuitem" className="session-list-context-item" onClick={() => { onOpenModel(); onClose(); }}>
          <span className="session-list-context-item-main"><Bot size={14} aria-hidden="true" /><span>{t('Session model')}</span></span>
        </button>
      )}
      {onOpenSearch && (
        <button type="button" role="menuitem" className="session-list-context-item" onClick={() => { onOpenSearch(); onClose(); }}>
          <span className="session-list-context-item-main"><Search size={14} aria-hidden="true" /><span>{t('Search messages')}</span></span>
        </button>
      )}
      <button type="button" role="menuitem" className="session-list-context-item" onClick={handleToggleCodeCollapse}>
        <span className="session-list-context-item-main">
          {codeCollapsed ? <ChevronsUpDown size={14} aria-hidden="true" /> : <ChevronsDownUp size={14} aria-hidden="true" />}
          <span>{t(codeCollapsed ? 'Expand code previews' : 'Collapse code previews')}</span>
        </span>
      </button>
      {onToggleAutoScroll && (
        <button type="button" role="menuitem" className="session-list-context-item" onClick={() => { onToggleAutoScroll(); onClose(); }}>
          <span className="session-list-context-item-main">
            <ScrollText size={14} aria-hidden="true" />
            <span>{t(autoScrollEnabled ? 'Disable auto-scroll' : 'Enable auto-scroll')}</span>
          </span>
        </button>
      )}

      <div className="session-context-verbosity" role="group" aria-label={t('Tool chain display')}>
        <span className="session-context-verbosity-label">{t('Tool chain display')}</span>
        <div className="session-context-verbosity-pills">
          {TOOL_CHAIN_VERBOSITY_OPTIONS.map(option => (
            <button
              key={option.value}
              type="button"
              aria-pressed={toolVerbosity === option.value}
              className={toolVerbosity === option.value ? 'is-active' : undefined}
              onClick={() => { setToolVerbosity(option.value); onClose(); }}
            >
              {t(option.labelKey)}
            </button>
          ))}
        </div>
      </div>

      {(onCompact || onRefresh) && <div className="session-list-context-divider" role="separator" />}
      {onCompact && (
        <button type="button" role="menuitem" disabled={compactDisabled} className="session-list-context-item" onClick={() => { onCompact(); onClose(); }}>
          <span className="session-list-context-item-main"><Sparkles size={14} aria-hidden="true" /><span>{t('Compact session')}</span></span>
        </button>
      )}
      {onRefresh && (
        <button type="button" role="menuitem" className="session-list-context-item" onClick={() => { onRefresh(); onClose(); }}>
          <span className="session-list-context-item-main"><RefreshCcw size={14} aria-hidden="true" /><span>{t('Refresh')}</span></span>
        </button>
      )}

      {showOrganization && prefsReady && (
        <>
          <div className="session-list-context-divider" role="separator" />
          <SessionOrganizationActions sessionKey={session.sessionKey} />
        </>
      )}

      {(onRename || onShare || onPinChange || onHideChange || onArchiveChange) && (
        <div className="session-list-context-divider" role="separator" />
      )}
      {onRename && (
        <button type="button" role="menuitem" className="session-list-context-item" onClick={() => { onRename(); onClose(); }}>
          <span className="session-list-context-item-main"><Pencil size={14} aria-hidden="true" /><span>{t('Rename session')}</span></span>
        </button>
      )}
      {onShare && (
        <button type="button" role="menuitem" className="session-list-context-item" onClick={() => { onShare(); onClose(); }}>
          <span className="session-list-context-item-main"><Share2 size={14} aria-hidden="true" /><span>{t('Share to Hub…')}</span></span>
        </button>
      )}
      {onPinChange && (
        <button type="button" role="menuitem" className="session-list-context-item" onClick={() => { onPinChange(!isPinned); onClose(); }}>
          <span className="session-list-context-item-main">
            {isPinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
            <span>{t(isPinned ? 'Unpin session' : 'Pin session')}</span>
          </span>
        </button>
      )}
      {onHideChange && (
        <button type="button" role="menuitem" className="session-list-context-item" onClick={() => { onHideChange(!isHidden); onClose(); }}>
          <span className="session-list-context-item-main">
            {isHidden ? <Eye size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />}
            <span>{t(isHidden ? 'Restore session' : 'Hide session')}</span>
          </span>
        </button>
      )}
      {onArchiveChange && (
        <button type="button" role="menuitem" className="session-list-context-item" onClick={() => { onArchiveChange(!isArchived); onClose(); }}>
          <span className="session-list-context-item-main">
            {isArchived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />}
            <span>{t(isArchived ? 'Unarchive session' : 'Archive session')}</span>
          </span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className="session-list-context-item"
        onClick={() => {
          void navigator.clipboard?.writeText(session.sessionKey).catch(() => {});
          onClose();
        }}
      >
        <span className="session-list-context-item-main"><Copy size={14} aria-hidden="true" /><span>{t('Copy session key')}</span></span>
      </button>
      {onDelete && (
        <>
          <div className="session-list-context-divider" role="separator" />
          <button type="button" role="menuitem" disabled={deleteDisabled} className="session-list-context-item is-danger" onClick={() => { onDelete(); onClose(); }}>
            <span className="session-list-context-item-main"><Trash2 size={14} aria-hidden="true" /><span>{t('Delete session…')}</span></span>
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
