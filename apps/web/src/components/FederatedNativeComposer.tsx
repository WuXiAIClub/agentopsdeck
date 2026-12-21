import { useRef, useState } from 'react';
import { ChevronDown, Minimize2, Paperclip, Send, Square, X } from 'lucide-react';
import { MAX_MESSAGE_CHARS } from '@agentopsdeck/shared';
import { useI18n } from '../lib/i18n';
import { isPlainEnter } from '../lib/ime';
import { cn } from '../lib/cn';
import { Button } from './ui/button';

export type FederatedAttachment = {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
  size: number;
};

const MAX_MEDIA_ITEMS = 8;
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function readAttachment(file: File): Promise<FederatedAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('Failed to read file'));
        return;
      }
      resolve({
        id: crypto.randomUUID(),
        name: file.name || 'attachment',
        mimeType: file.type || 'application/octet-stream',
        dataUrl: reader.result,
        size: file.size,
      });
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

export function FederatedNativeComposer({
  draft,
  onDraftChange,
  attachments,
  onAttachmentsChange,
  busy = false,
  running = false,
  canAttach = true,
  canCompact = false,
  canInterrupt = true,
  maxChars = MAX_MESSAGE_CHARS,
  notice,
  error,
  onSubmit,
  onStop,
  onCompact,
  extraFooter,
}: {
  draft: string;
  onDraftChange: (value: string) => void;
  attachments: FederatedAttachment[];
  onAttachmentsChange: (updater: (prev: FederatedAttachment[]) => FederatedAttachment[]) => void;
  busy?: boolean;
  running?: boolean;
  canAttach?: boolean;
  canCompact?: boolean;
  canInterrupt?: boolean;
  maxChars?: number;
  notice?: string;
  error?: string;
  onSubmit: () => void | Promise<void>;
  onStop?: () => void | Promise<void>;
  onCompact?: () => void | Promise<void>;
  extraFooter?: React.ReactNode;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [localError, setLocalError] = useState('');

  const messageTooLong = draft.length > maxChars;
  const sendDisabled = busy || messageTooLong || (!draft.trim() && attachments.length === 0);
  const totalBytes = attachments.reduce((sum, item) => sum + item.size, 0);

  const addFiles = async (files: FileList | File[]) => {
    if (!canAttach) return;
    const picked = Array.from(files).slice(0, Math.max(0, MAX_MEDIA_ITEMS - attachments.length));
    if (!picked.length) return;
    const loaded: FederatedAttachment[] = [];
    let rejected = '';
    for (const file of picked) {
      if (file.size > MAX_MEDIA_BYTES) {
        rejected = `${file.name} > 5 MiB`;
        continue;
      }
      try {
        loaded.push(await readAttachment(file));
      } catch {
        rejected = file.name;
      }
    }
    setLocalError(rejected);
    if (loaded.length) {
      onAttachmentsChange(prev => [...prev, ...loaded].slice(0, MAX_MEDIA_ITEMS));
    }
  };

  const displayError = error || localError;

  return (
    <form
      className="composer shrink-0 px-3 pt-1.5 pb-2.5"
      onSubmit={event => {
        event.preventDefault();
        if (!sendDisabled) void onSubmit();
      }}
    >
      <input
        ref={fileInputRef}
        className="hidden"
        type="file"
        multiple
        accept="image/*,.txt,.md,.json,.csv,.log,.ts,.tsx,.js,.py"
        onChange={event => {
          if (event.target.files) void addFiles(event.target.files);
          event.currentTarget.value = '';
        }}
      />
      <div
        className="relative min-w-0 rounded-[1.25rem] border border-slate-200/90 bg-white/92 p-1.5 transition focus-within:border-slate-300 dark:border-slate-700/80 dark:bg-slate-900/90 dark:focus-within:border-slate-600"
        onDragOver={event => {
          if (canAttach && event.dataTransfer?.types?.includes('Files')) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDrop={event => {
          if (!canAttach) return;
          const files = Array.from(event.dataTransfer?.files ?? []);
          if (!files.length) return;
          event.preventDefault();
          void addFiles(files);
        }}
      >
        {displayError ? (
          <div className="mb-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300">
            {displayError}
          </div>
        ) : null}
        {notice ? (
          <p role="status" className="mb-1.5 px-2.5 pt-1 text-xs text-slate-500 dark:text-slate-400">
            {notice}
          </p>
        ) : null}
        {attachments.length > 0 ? (
          <div className="mb-2 flex flex-wrap gap-2 px-1" aria-label={t('Pending attachments')}>
            {attachments.map(item => (
              <div
                key={item.id}
                className="inline-flex max-w-[200px] items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white px-2 py-1 text-xs shadow-sm dark:border-slate-700 dark:bg-slate-800"
              >
                {item.mimeType.startsWith('image/') && (
                  <img src={item.dataUrl} alt={item.name} className="h-6 w-6 shrink-0 rounded object-cover" />
                )}
                <span className="truncate font-medium">{item.name}</span>
                <button
                  type="button"
                  aria-label={t('Remove')}
                  className="shrink-0 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  onClick={() => onAttachmentsChange(prev => prev.filter(a => a.id !== item.id))}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        <textarea
          ref={inputRef}
          name="sharedDraft"
          aria-label={t('Message this agent…')}
          className="desktop-composer-textarea block max-h-[160px] min-h-[76px] w-full resize-none overflow-y-hidden border-0 bg-white/95 px-3 py-2.5 !text-[12px] font-medium !leading-[1.25] text-slate-950 caret-blue-600 outline-none placeholder:font-medium placeholder:text-slate-500 transition-colors hover:bg-white focus:bg-white focus:text-slate-950 focus:caret-blue-600 focus:ring-0 disabled:bg-slate-50 disabled:text-slate-500 dark:bg-slate-900/90 dark:text-slate-100 dark:placeholder:text-slate-400 dark:hover:bg-slate-900 dark:focus:bg-slate-900 dark:focus:text-slate-100 xl:max-h-[220px] xl:min-h-[104px] xl:py-3"
          value={draft}
          rows={3}
          disabled={busy}
          placeholder={t(running ? 'Previous run is active; your message will be queued…' : 'Message this agent…')}
          onChange={event => {
            onDraftChange(event.target.value);
            if (localError) setLocalError('');
          }}
          onPaste={event => {
            if (!canAttach || !event.clipboardData.files.length) return;
            event.preventDefault();
            void addFiles(event.clipboardData.files);
          }}
          onKeyDown={event => {
            if (isPlainEnter(event)) {
              event.preventDefault();
              if (!sendDisabled) void onSubmit();
            }
          }}
        />
        <div
          className="desktop-composer-toolbar flex items-center gap-2 border-t border-slate-100 px-2 pt-1.5 pb-0.5 dark:border-slate-800"
          aria-label={t('Composer tools')}
        >
          <div className="min-w-0 flex-1 text-[0.66rem] font-semibold text-slate-400">
            <span className="block truncate">
              {attachments.length
                ? t('{count}/{max} attachments · {size}', {
                    count: String(attachments.length),
                    max: String(MAX_MEDIA_ITEMS),
                    size: formatBytes(totalBytes),
                  })
                : t('Enter to send · Shift+Enter newline')}
            </span>
            <span className={cn('tabular-nums', messageTooLong && 'text-red-600')}>
              {draft.length.toLocaleString()}/{maxChars.toLocaleString()}
            </span>
          </div>
          {running && canInterrupt && onStop ? (
            <Button
              variant="ghost"
              size="icon"
              className="composer-action text-rose-600 dark:text-rose-400"
              type="button"
              disabled={busy}
              onClick={() => void onStop()}
              aria-label={t('Stop current run')}
              title={t('Stop current run')}
            >
              <Square size={15} fill="currentColor" />
            </Button>
          ) : null}
          {!running && canCompact && onCompact ? (
            <Button
              variant="ghost"
              size="icon"
              className="composer-action"
              type="button"
              disabled={busy}
              onClick={() => void onCompact()}
              aria-label={t('Compact session')}
              title={t('Compact session')}
            >
              <Minimize2 size={16} />
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon"
            className="composer-action"
            type="button"
            disabled={busy || !canAttach || attachments.length >= MAX_MEDIA_ITEMS}
            onClick={() => fileInputRef.current?.click()}
            aria-label={t('Attach file')}
            title={t(canAttach ? 'Attach file' : 'This Agent accepts text only')}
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
            aria-label={t('Collapse message box')}
            title={t('Collapse message box')}
          >
            <ChevronDown size={17} />
          </Button>
          <Button
            className="composer-send"
            type="submit"
            disabled={sendDisabled}
            aria-label={t('Send message')}
          >
            {busy ? '...' : <><Send size={17} /> {t(running ? 'Queue' : 'Send')}</>}
          </Button>
        </div>
        {extraFooter}
      </div>
    </form>
  );
}
