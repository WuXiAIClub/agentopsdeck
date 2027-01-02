import { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { SESSION_ICON_PRESETS, validSessionIcon, type WorkspaceSessionStyle } from '@agentopsdeck/shared';
import { useI18n } from '../lib/i18n';
import { SessionAvatarIcon } from './SessionAvatarIcon';

export function SessionIconPicker({
  sessionKey,
  style,
  onSelectIcon,
  onClearIcon,
}: {
  sessionKey: string;
  style?: WorkspaceSessionStyle | undefined;
  onSelectIcon: (icon: string) => void;
  onClearIcon: () => void;
}) {
  const { t } = useI18n();
  const [emojiDraft, setEmojiDraft] = useState(
    style?.icon && !(SESSION_ICON_PRESETS as readonly string[]).includes(style.icon) ? style.icon : '',
  );
  useEffect(() => {
    setEmojiDraft(style?.icon && !(SESSION_ICON_PRESETS as readonly string[]).includes(style.icon) ? style.icon : '');
  }, [sessionKey, style?.icon]);

  return (
    <div className="session-icon-picker" role="group" aria-label={t('Session icon')}>
      <span className="session-icon-picker-label">{t('Session icon')}</span>
      <div className="session-icon-grid">
        {SESSION_ICON_PRESETS.map(preset => (
          <button
            key={preset}
            type="button"
            className="session-icon-btn"
            aria-label={`${t('Session icon')} ${preset}`}
            aria-pressed={style?.icon === preset}
            title={preset}
            onClick={() => onSelectIcon(preset)}
          >
            <SessionAvatarIcon icon={preset} color={style?.icon === preset ? (style?.color ?? '#2563eb') : undefined} size={13} />
          </button>
        ))}
      </div>
      <div className="session-icon-custom-row">
        <input
          name="sessionorganization-icon-emoji"
          type="text"
          className="session-icon-emoji-input"
          value={emojiDraft}
          maxLength={16}
          placeholder={t('Emoji…')}
          aria-label={t('Custom emoji icon')}
          onChange={event => {
            const next = event.target.value.trim();
            setEmojiDraft(next);
            if (next && validSessionIcon(next)) {
              onSelectIcon(next);
            }
          }}
        />
        <button
          type="button"
          className="session-icon-reset-btn"
          title={t('Default icon')}
          aria-label={t('Default icon')}
          aria-pressed={!style?.icon}
          onClick={() => {
            setEmojiDraft('');
            onClearIcon();
          }}
        >
          <RotateCcw size={11} />
        </button>
      </div>
    </div>
  );
}
