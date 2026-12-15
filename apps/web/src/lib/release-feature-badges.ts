import { AGENTOPSDECK_VERSION } from '@agentopsdeck/shared';

export type ContextMenuFeatureId =
  | 'moderator-control-center'
  | 'moderator-mode-template'
  | 'workspace-overview'
  | 'multi-session-switcher'
  | 'connector-terminal'
  | 'orchestration-stage'
  | 'card-stack'
  | 'notebook-group';

export interface ReleaseFeatureMeta {
  readonly introducedIn: string;
}

export const CONTEXT_MENU_RELEASE_FEATURES: Readonly<Record<ContextMenuFeatureId, ReleaseFeatureMeta>> = {
  'moderator-control-center': { introducedIn: '1.0.3' },
  'moderator-mode-template': { introducedIn: '1.0.3' },
  'workspace-overview': { introducedIn: '1.0.3' },
  'multi-session-switcher': { introducedIn: '1.0.2' },
  'connector-terminal': { introducedIn: '1.0.2' },
  'orchestration-stage': { introducedIn: '1.0.4' },
  'card-stack': { introducedIn: '1.0.5' },
  'notebook-group': { introducedIn: '1.0.5' },
};

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parseSemver(version: string): ParsedSemver | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/**
 * Returns true when `introducedIn` falls within the most recent `releaseWindow`
 * releases relative to `currentVersion` (default: 2 releases, e.g. 1.0.2 & 1.0.3
 * when current is 1.0.3).
 */
export function isRecentReleaseVersion(
  introducedIn: string,
  currentVersion: string = AGENTOPSDECK_VERSION,
  releaseWindow = 2,
): boolean {
  if (releaseWindow < 1) return false;
  const introduced = parseSemver(introducedIn);
  const current = parseSemver(currentVersion);
  if (!introduced || !current) return false;

  if (introduced.major !== current.major) return false;

  if (introduced.minor === current.minor) {
    const patchDelta = current.patch - introduced.patch;
    return patchDelta >= 0 && patchDelta < releaseWindow;
  }

  if (current.minor - introduced.minor === 1 && current.patch === 0 && releaseWindow >= 2) {
    return true;
  }

  return false;
}

export function isNewContextMenuFeature(
  featureId: ContextMenuFeatureId,
  currentVersion: string = AGENTOPSDECK_VERSION,
  releaseWindow = 2,
): boolean {
  const meta = CONTEXT_MENU_RELEASE_FEATURES[featureId];
  return Boolean(meta && isRecentReleaseVersion(meta.introducedIn, currentVersion, releaseWindow));
}
