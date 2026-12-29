import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, Minimize2, Send, Square, X } from 'lucide-react';
import { MAX_MESSAGE_CHARS } from '@agentopsdeck/shared';
import { useI18n } from '../lib/i18n';
import { isPlainEnter } from '../lib/ime';
import { getSpeechRecognitionConstructor, getVoiceUnavailableReason, type SpeechRecognitionLike } from '../lib/session-utils';
import { DesktopComposerDock } from './DesktopComposerDock';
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
  extraBanner,
  extraToolbarActions,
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
  extraBanner?: React.ReactNode;
  extraToolbarActions?: React.ReactNode;
  extraFooter?: React.ReactNode;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [localError, setLocalError] = useState('');
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const voiceBaseRef = useRef('');
  const [voiceState, setVoiceState] = useState<'idle' | 'listening' | 'unsupported'>(() =>
    getSpeechRecognitionConstructor() ? 'idle' : 'unsupported',
  );
  const [voiceError, setVoiceError] = useState('');

  const discardVoiceInput = useCallback(() => {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    try { rec?.abort(); } catch { /* ignore */ }
    setVoiceState(getSpeechRecognitionConstructor() ? 'idle' : 'unsupported');
  }, []);

  useEffect(() => () => discardVoiceInput(), [discardVoiceInput]);

  const toggleVoiceInput = () => {
    if (voiceState === 'listening') {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      try { rec?.stop(); } catch { /* ignore */ }
      setVoiceState('idle');
      return;
    }
    const Recognition = getSpeechRecognitionConstructor();
    if (!Recognition) {
      setVoiceState('unsupported');
      setVoiceError(getVoiceUnavailableReason() ?? 'Voice input unavailable');
      return;
    }
    setVoiceError('');
    voiceBaseRef.current = draft;
    try {
      const rec = new Recognition();
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (event) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          const item = event.results[i];
          const text = item?.[0]?.transcript;
          if (text) transcript += text;
        }
        const prefix = voiceBaseRef.current;
        const spacer = prefix && !/\s$/.test(prefix) && transcript ? ' ' : '';
        onDraftChange(`${prefix}${spacer}${transcript}`);
      };
      rec.onerror = (event) => {
        recognitionRef.current = null;
        setVoiceState('idle');
        if (event.error && event.error !== 'aborted' && event.error !== 'no-speech') {
          setVoiceError(String(event.error));
        }
      };
      rec.onend = () => {
        if (recognitionRef.current === rec) {
          recognitionRef.current = null;
          setVoiceState('idle');
        }
      };
      recognitionRef.current = rec;
      setVoiceState('listening');
      rec.start();
    } catch (err) {
      recognitionRef.current = null;
      setVoiceState('idle');
      setVoiceError(err instanceof Error ? err.message : 'Voice input unavailable');
    }
  };

  const messageTooLong = draft.length > maxChars;
  const sendDisabled = messageTooLong || (!draft.trim() && attachments.length === 0);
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
    <DesktopComposerDock
      busy={busy || !!displayError}
      revealLabel={t(draft || attachments.length ? 'Continue draft' : 'Write a message')}
      inputRef={inputRef}
      fileInputRef={fileInputRef}
      fileInputName="federated-composer-attachment"
      fileAccept="image/*,.txt,.md,.json,.csv,.log,.ts,.tsx,.js,.py"
      onFilesSelected={files => { void addFiles(files); }}
      onDropFiles={files => { void addFiles(files); }}
      bannerSlot={<>
        {extraBanner}
        {displayError ? (
          <div className="mb-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300">
            {displayError}
          </div>
        ) : null}
        {voiceError ? (
          <div className="mb-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-700 dark:border-amber-800/60 dark:bg-amber-950/50 dark:text-amber-300">
            {t(voiceError as Parameters<typeof t>[0])}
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
      </>}
      textareaName="sharedDraft"
      textareaAriaLabel={t('Message this agent…')}
      text={draft}
      disabled={false}
      placeholder={t(running ? 'Previous run is active; your message will be queued…' : 'Message this agent…')}
      onPaste={event => {
        if (!canAttach || !event.clipboardData.files.length) return;
        event.preventDefault();
        void addFiles(event.clipboardData.files);
      }}
      onChange={event => {
        if (recognitionRef.current) discardVoiceInput();
        onDraftChange(event.target.value);
        if (localError) setLocalError('');
      }}
      onKeyDown={event => {
        if (isPlainEnter(event)) {
          event.preventDefault();
          if (!sendDisabled) void onSubmit();
        }
      }}
      toolbarAriaLabel={t('Composer tools')}
      statusText={attachments.length
        ? t('{count}/{max} attachments · {size}', {
            count: String(attachments.length),
            max: String(MAX_MEDIA_ITEMS),
            size: formatBytes(totalBytes),
          })
        : t('Enter to send · Shift+Enter newline')}
      charCount={`${draft.length.toLocaleString()}/${maxChars.toLocaleString()}`}
      charCountError={messageTooLong}
      toolbarActions={<>
        {extraToolbarActions}
        <Button
          variant="ghost"
          size="icon"
          className="composer-action"
          data-listening={voiceState === 'listening'}
          type="button"
          disabled={busy}
          onClick={toggleVoiceInput}
          aria-pressed={voiceState === 'listening'}
          aria-label={t(voiceState === 'listening' ? 'Stop voice input' : 'Start voice input')}
          title={voiceState === 'unsupported' ? t((getVoiceUnavailableReason() ?? 'Voice input unavailable') as Parameters<typeof t>[0]) : t('Dictate editable text')}
        >
          <Mic size={18} />
        </Button>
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
      </>}
      attachDisabled={!canAttach || attachments.length >= MAX_MEDIA_ITEMS}
      attachLabel={t('Attach file')}
      attachTitle={t(canAttach ? 'Attach file' : 'This Agent accepts text only')}
      collapseLabel={t('Collapse message box')}
      sendDisabled={sendDisabled}
      sendLabel={t('Send message')}
      sendContent={<><Send size={17} /> {t(running ? 'Queue' : 'Send')}</>}
      onSubmit={event => {
        event.preventDefault();
        if (!sendDisabled) void onSubmit();
      }}
      footerSlot={extraFooter}
    />
  );
}
