import type { ClipboardEventHandler, ChangeEventHandler, FormEventHandler, KeyboardEventHandler, ReactElement, ReactNode, RefObject } from 'react';
import { ChevronDown, Paperclip, Pencil } from 'lucide-react';
import { cn } from '../lib/cn';
import { Button } from './ui/button';

export function DesktopComposerDock({
  busy,
  revealLabel,
  onReveal,
  inputRef,
  fileInputRef,
  fileInputName = 'composer-attachment',
  fileAccept,
  onFilesSelected,
  onDropFiles,
  topSlot,
  bannerSlot,
  textareaName = 'main-textarea-4',
  textareaAriaLabel,
  text,
  rows = 3,
  disabled = false,
  placeholder,
  onPaste,
  onChange,
  onKeyDown,
  wrapTextarea,
  statusText,
  toolbarAriaLabel = 'Composer tools',
  charCount,
  charCountError = false,
  toolbarActions,
  attachDisabled,
  attachTitle,
  attachLabel,
  collapseLabel,
  sendDisabled,
  sendLabel,
  sendContent,
  onSubmit,
  footerSlot,
}: {
  busy: boolean;
  revealLabel: string;
  onReveal?: () => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  fileInputName?: string;
  fileAccept: string;
  onFilesSelected: (files: File[]) => void;
  onDropFiles: (files: File[]) => void;
  topSlot?: ReactNode;
  bannerSlot?: ReactNode;
  textareaName?: string;
  textareaAriaLabel?: string;
  text: string;
  rows?: number;
  disabled?: boolean;
  placeholder: string;
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>;
  onChange: ChangeEventHandler<HTMLTextAreaElement>;
  onKeyDown: KeyboardEventHandler<HTMLTextAreaElement>;
  wrapTextarea?: (textarea: ReactElement) => ReactNode;
  statusText: string;
  toolbarAriaLabel?: string;
  charCount: string;
  charCountError?: boolean;
  toolbarActions?: ReactNode;
  attachDisabled: boolean;
  attachTitle: string;
  attachLabel: string;
  collapseLabel: string;
  sendDisabled: boolean;
  sendLabel: string;
  sendContent: ReactNode;
  onSubmit: FormEventHandler<HTMLFormElement>;
  footerSlot?: ReactNode;
}) {
  const textarea = (
    <textarea
      name={textareaName}
      aria-label={textareaAriaLabel}
      className="desktop-composer-textarea block max-h-[160px] min-h-[76px] w-full resize-none overflow-y-hidden border-0 bg-white/95 px-3 py-2.5 !text-[12px] font-medium !leading-[1.25] text-slate-950 caret-blue-600 outline-none placeholder:font-medium placeholder:text-slate-500 transition-colors hover:bg-white focus:bg-white focus:text-slate-950 focus:caret-blue-600 focus:ring-0 disabled:bg-slate-50 disabled:text-slate-500 xl:max-h-[220px] xl:min-h-[104px] xl:py-3"
      ref={inputRef}
      value={text}
      rows={rows}
      disabled={disabled}
      onPaste={onPaste}
      onChange={onChange}
      onKeyDown={onKeyDown}
      placeholder={placeholder}
    />
  );

  return (
    <div className="desktop-composer-dock" data-busy={busy}>
      <button
        type="button"
        className="composer-reveal"
        onClick={() => {
          const pane = inputRef.current?.closest<HTMLElement>('[data-workspace-pane],[data-os-window]');
          if (pane) {
            delete pane.dataset.composerReading;
            delete pane.dataset.composerCollapsed;
            pane.dataset.hoverComposer = 'true';
          }
          onReveal?.();
          inputRef.current?.focus({ preventScroll: true });
        }}
      >
        <Pencil size={13} />
        <span>{revealLabel}</span>
      </button>
      <form
        className="desktop-message-form shrink-0 flex flex-col gap-2 border-t border-white/60 bg-white/82 px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] xl:gap-2.5 xl:px-4 xl:py-3"
        onSubmit={onSubmit}
      >
        {topSlot}
        <input
          name={fileInputName}
          ref={fileInputRef}
          className="hidden"
          type="file"
          accept={fileAccept}
          multiple
          onChange={event => {
            const files = [...(event.currentTarget.files ?? [])];
            event.currentTarget.value = '';
            onFilesSelected(files);
          }}
        />
        <div
          className="relative min-w-0 rounded-[1.25rem] border border-slate-200/90 bg-white/92 p-1.5 transition focus-within:border-slate-300"
          onDragOver={event => {
            if (event.dataTransfer?.types?.includes('Files')) {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
            }
          }}
          onDrop={event => {
            const files = Array.from(event.dataTransfer?.files ?? []);
            if (!files.length) return;
            event.preventDefault();
            onDropFiles(files);
          }}
        >
          {bannerSlot}
          {wrapTextarea ? wrapTextarea(textarea) : textarea}
          <div className="desktop-composer-toolbar flex items-center gap-2 border-t border-slate-100 px-2 pt-1.5 pb-0.5" aria-label={toolbarAriaLabel}>
            <div className="min-w-0 flex-1 text-[0.66rem] font-semibold text-slate-400">
              <span className="block truncate">{statusText}</span>
              <span className={cn('block truncate tabular-nums', charCountError && 'text-red-600')}>{charCount}</span>
            </div>
            {toolbarActions}
            <Button
              variant="ghost"
              size="icon"
              className="composer-action"
              type="button"
              disabled={attachDisabled}
              onClick={() => fileInputRef.current?.click()}
              aria-label={attachLabel}
              title={attachTitle}
            >
              <Paperclip size={18} />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="composer-action composer-collapse-btn"
              type="button"
              onClick={() => {
                const pane = inputRef.current?.closest<HTMLElement>('[data-workspace-pane],[data-os-window]');
                if (pane) {
                  pane.dataset.composerCollapsed = 'true';
                  delete pane.dataset.hoverComposer;
                }
                inputRef.current?.blur();
              }}
              aria-label={collapseLabel}
              title={collapseLabel}
            >
              <ChevronDown size={17} />
            </Button>
            <Button
              className="composer-send"
              type="submit"
              disabled={sendDisabled}
              aria-label={sendLabel}
            >
              {sendContent}
            </Button>
          </div>
          {footerSlot}
        </div>
      </form>
    </div>
  );
}
