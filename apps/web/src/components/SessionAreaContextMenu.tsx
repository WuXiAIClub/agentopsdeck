import { lazy, Suspense, useEffect, useState, type RefObject } from 'react';
import type { SessionSummary } from '@agentopsdeck/shared';

export type SessionAreaContextMenuProps = {
  containerRef: RefObject<HTMLElement | null>;
  session: SessionSummary;
  onOpenModel?: (() => void) | undefined;
  onOpenSearch?: (() => void) | undefined;
  onCompact?: (() => void) | undefined;
  compactDisabled?: boolean | undefined;
  onRefresh?: (() => void) | undefined;
  onRename?: (() => void) | undefined;
  onShare?: (() => void) | undefined;
  onPinChange?: ((pinned: boolean) => void) | undefined;
  onHideChange?: ((hidden: boolean) => void) | undefined;
  onArchiveChange?: ((archived: boolean) => void) | undefined;
  onDelete?: (() => void) | undefined;
  deleteDisabled?: boolean | undefined;
  autoScrollEnabled?: boolean | undefined;
  onToggleAutoScroll?: (() => void) | undefined;
  showOrganization?: boolean | undefined;
};

const LazySessionAreaContextMenuPanel = lazy(() =>
  import('./SessionAreaContextMenuPanel').then(module => ({ default: module.SessionAreaContextMenuPanel })),
);

export function SessionAreaContextMenu(props: SessionAreaContextMenuProps) {
  const { containerRef } = props;
  const [point, setPoint] = useState<{ x: number; y: number }>();

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onContext = (event: MouseEvent) => {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        event.defaultPrevented ||
        target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), a, .workspace-session-hub-list, .workspace-terminal')
      ) {
        return;
      }
      const selection = window.getSelection();
      if (selection?.toString() && selection.containsNode(target, true)) return;
      event.preventDefault();
      event.stopPropagation();
      setPoint({ x: event.clientX, y: event.clientY });
    };
    el.addEventListener('contextmenu', onContext);
    return () => el.removeEventListener('contextmenu', onContext);
  }, [containerRef]);

  if (!point) return null;
  return (
    <Suspense fallback={null}>
      <LazySessionAreaContextMenuPanel {...props} point={point} onClose={() => setPoint(undefined)} />
    </Suspense>
  );
}
