import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { CaptionIconButton } from './CaptionIconButton';
import { useI18n } from '../lib/i18n';
import { useCodePreviewCollapse } from '../lib/code-preview-collapse';

export function CodePreviewCollapseButton({ priority = 52 }: { priority?: number | undefined }) {
  const { t } = useI18n();
  const { collapsed, toggleAll } = useCodePreviewCollapse();
  const label = t(collapsed ? 'Expand code previews' : 'Collapse code previews');
  return (
    <CaptionIconButton
      priority={priority}
      label={label}
      title={label}
      aria-pressed={collapsed}
      onClick={event => {
        const scope = event.currentTarget.closest('.desktop-session-frame, .mobile-session-detail-shell, [data-workspace-pane], .workspace-session-hub-pane');
        scope?.querySelectorAll<HTMLElement>('.message-selection-surface').forEach(el => {
          el.dispatchEvent(new CustomEvent('agentopsdeck:preserve-scroll-anchor', { detail: { durationMs: 360 } }));
        });
        toggleAll();
      }}
    >
      {collapsed ? <ChevronsUpDown size={13} /> : <ChevronsDownUp size={13} />}
    </CaptionIconButton>
  );
}
