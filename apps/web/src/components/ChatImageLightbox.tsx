import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, X } from 'lucide-react';
import { useI18n } from '../lib/i18n';

export default function ChatImageLightbox({ src, name, onClose }: { src: string; name: string; onClose: () => void }) {
  const { t } = useI18n();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      returnFocusRef.current?.focus?.({ preventScroll: true });
    };
  }, [onClose]);

  const handleBackdropPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) {
      event.preventDefault();
      onClose();
    }
  };

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      className="chat-image-lightbox-scrim"
      data-chat-image-lightbox="true"
      role="dialog"
      aria-modal="true"
      aria-label={name || t('Image preview')}
      onPointerDown={handleBackdropPointerDown}
    >
      <div
        className="chat-image-lightbox-stage"
        onPointerDown={event => {
          if (event.target === event.currentTarget) {
            event.preventDefault();
            onClose();
          }
        }}
      >
        <div className="chat-image-lightbox-toolbar">
          <span className="chat-image-lightbox-title" title={name}>{name || t('Image')}</span>
          <div className="chat-image-lightbox-actions">
            <a
              className="chat-image-lightbox-btn"
              href={src}
              target="_blank"
              rel="noreferrer"
              title={t('Open in new tab')}
              aria-label={t('Open in new tab')}
            >
              <ExternalLink size={15} aria-hidden="true" />
            </a>
            <button
              ref={closeButtonRef}
              type="button"
              className="chat-image-lightbox-btn"
              title={t('Close preview')}
              aria-label={t('Close preview')}
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
        <img
          className="chat-image-lightbox-img"
          src={src}
          alt={name}
          decoding="async"
          referrerPolicy="no-referrer"
        />
      </div>
    </div>,
    document.body,
  );
}
