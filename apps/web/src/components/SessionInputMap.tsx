import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Paperclip } from 'lucide-react';
import type { ChatMessage } from '@agentopsdeck/shared';
import { useI18n } from '../lib/i18n';
import { extractUserInputMapItems, type SessionInputMapItem } from '../lib/session-input-map';
import './session-input-map.css';

export const SessionInputMap = React.memo(function SessionInputMap({
  messages,
  scrollContainerRef,
  onJumpToMessage,
}: {
  messages: readonly ChatMessage[];
  scrollContainerRef: React.RefObject<HTMLElement | null>;
  onJumpToMessage: (messageId: string) => void;
}) {
  const { t, locale } = useI18n();
  const items = useMemo(
    () => extractUserInputMapItems(messages, t('Attachment')),
    [messages, t],
  );
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [popoverTop, setPopoverTop] = useState<number>(0);
  const railRef = useRef<HTMLDivElement | null>(null);
  const glassRef = useRef<HTMLDivElement | null>(null);
  const stickMapBottomRef = useRef(true);

  const itemIdsKey = useMemo(() => items.map(item => item.id).join('\0'), [items]);

  // Keep the latest inputs visible at the bottom when items load or append,
  // unless the user scrolled upward inside the map rail to inspect older items.
  useEffect(() => {
    const el = glassRef.current;
    if (!el || items.length === 0) return;
    if (stickMapBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [itemIdsKey, items.length]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || items.length === 0) {
      setActiveId(null);
      return;
    }

    let rafId = 0;
    const computeActive = () => {
      rafId = 0;
      const containerRect = container.getBoundingClientRect();
      if (containerRect.height <= 0) return;
      const anchorY = containerRect.top + containerRect.height * 0.32;
      let bestId: string | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;

      for (const item of items) {
        const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(item.id)
          : item.id.replace(/["\\]/g, '\\$&');
        const el = container.querySelector<HTMLElement>(`[data-message-search-id="${escaped}"]`);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const midY = rect.top + Math.min(rect.height, 80) * 0.5;
        const distance = Math.abs(midY - anchorY);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestId = item.id;
        }
      }
      setActiveId(bestId ?? items[items.length - 1]!.id);
    };

    const schedule = () => {
      if (!rafId) rafId = window.requestAnimationFrame(computeActive);
    };

    computeActive();
    container.addEventListener('scroll', schedule, { passive: true });
    return () => {
      container.removeEventListener('scroll', schedule);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [scrollContainerRef, itemIdsKey, items]);

  if (items.length === 0) return null;

  const hoveredItem: SessionInputMapItem | undefined = hoveredId
    ? items.find(item => item.id === hoveredId)
    : undefined;

  const updateHover = (item: SessionInputMapItem, target: HTMLButtonElement) => {
    setHoveredId(item.id);
    const railRect = railRef.current?.getBoundingClientRect();
    const btnRect = target.getBoundingClientRect();
    if (railRect) {
      const rawTop = Math.round(btnRect.top - railRect.top + btnRect.height / 2);
      const clamped = railRect.height > 48
        ? Math.max(24, Math.min(railRect.height - 24, rawTop))
        : Math.max(0, rawTop);
      setPopoverTop(clamped);
    }
  };

  return (
    <nav
      ref={railRef}
      className="session-input-map"
      data-testid="session-input-map"
      aria-label={t('Input map')}
      onMouseLeave={() => setHoveredId(null)}
    >
      <div
        ref={glassRef}
        className="session-input-map-glass"
        onScroll={event => {
          const el = event.currentTarget;
          stickMapBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
        }}
      >
        <div className="session-input-map-dots" role="list">
          {items.map(item => {
            const isActive = item.id === activeId;
            const isHovered = item.id === hoveredId;
            return (
              <button
                key={item.id}
                type="button"
                role="listitem"
                className={`session-input-map-dot${isActive ? ' is-active' : ''}${isHovered ? ' is-hovered' : ''}`}
                aria-label={t('Jump to input #{index}: {preview}', { index: item.index, preview: item.preview.slice(0, 60) })}
                aria-current={isActive ? 'location' : undefined}
                onMouseEnter={event => updateHover(item, event.currentTarget)}
                onFocus={event => updateHover(item, event.currentTarget)}
                onBlur={() => setHoveredId(prev => (prev === item.id ? null : prev))}
                onClick={() => onJumpToMessage(item.id)}
              >
                <span className="session-input-map-pip" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>

      {hoveredItem ? (
        <div
          className="session-input-map-preview"
          role="tooltip"
          style={{ top: `${popoverTop}px` }}
        >
          <div className="session-input-map-preview-head">
            <span className="session-input-map-preview-index">
              {t('Input #{index}', { index: hoveredItem.index })}
            </span>
            <time
              className="session-input-map-preview-time"
              dateTime={new Date(hoveredItem.createdAt).toISOString()}
            >
              {new Date(hoveredItem.createdAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
            </time>
          </div>
          <p className="session-input-map-preview-text">{hoveredItem.preview}</p>
          {hoveredItem.mediaCount > 0 ? (
            <span className="session-input-map-preview-media">
              <Paperclip size={11} aria-hidden="true" />
              {t('{count} attachment(s)', { count: hoveredItem.mediaCount })}
            </span>
          ) : null}
        </div>
      ) : null}
    </nav>
  );
});
