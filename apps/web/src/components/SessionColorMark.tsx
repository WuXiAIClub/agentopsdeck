import { lazy, Suspense } from 'react';
import { useSessionTone, useWorkspacePreferences } from './WorkspacePreferences';

const LazySessionAvatarIcon = lazy(() =>
  import('./SessionAvatarIcon').then(module => ({ default: module.SessionAvatarIcon })),
);

export function SessionColorMark({ sessionKey }: { sessionKey: string }) {
  const tone = useSessionTone(sessionKey);
  const { value } = useWorkspacePreferences();
  const icon = value.sessions[sessionKey]?.icon;
  if (icon) {
    return (
      <span aria-hidden="true" data-session-color={sessionKey} data-session-icon={icon} className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
        <Suspense fallback={<span className="inline-block h-3 w-3 rounded-[0.25rem]" style={{ backgroundColor: tone.accent }} />}>
          <LazySessionAvatarIcon icon={icon} color={tone.accent} size={13} />
        </Suspense>
      </span>
    );
  }
  return <span aria-hidden="true" data-session-color={sessionKey} className="inline-block h-3 w-3 shrink-0 rounded-[0.25rem]" style={{ backgroundColor: tone.accent }} />;
}
