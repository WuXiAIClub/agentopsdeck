import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, ImageOff, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useI18n } from '../lib/i18n';

export default function ChatImageLightbox({ src, name, onClose }: { src: string; name: string; onClose: () => void }) {
  const { t } = useI18n();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const isDataUrl = src.startsWith('data:');

  useEffect(() => {
    setLoadFailed(false);
    setZoomed(false);
  }, [src]);

  useEffect(() => {
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus({ preventScroll: true });
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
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
      document.body.style.overflow = previousOverflow;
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
            {!loadFailed ? (
              <button
                type="button"
                className="chat-image-lightbox-btn"
                title={zoomed ? t('Fit to screen') : t('Actual size')}
                aria-label={zoomed ? t('Fit to screen') : t('Actual size')}
                onClick={() => setZoomed(current => !current)}
              >
                {zoomed ? <ZoomOut size={15} aria-hidden="true" /> : <ZoomIn size={15} aria-hidden="true" />}
              </button>
            ) : null}
            {!isDataUrl ? (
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
            ) : null}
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
        {loadFailed ? (
          <div className="flex min-h-40 min-w-60 flex-col items-center justify-center gap-2 rounded-2xl bg-slate-900/80 px-6 py-8 text-sm font-semibold text-slate-200">
            <ImageOff size={24} aria-hidden="true" />
            <span className="max-w-xs break-all text-center">{name || t('Image unavailable')}</span>
          </div>
        ) : (
          <img
            className={zoomed ? 'chat-image-lightbox-img max-h-none max-w-none cursor-zoom-out' : 'chat-image-lightbox-img cursor-zoom-in'}
            src={src}
            alt={name}
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setLoadFailed(true)}
            onClick={event => {
              event.stopPropagation();
              setZoomed(current => !current);
            }}
          />
        )}
      </div>
    </div>,
    document.body,
  );
}
