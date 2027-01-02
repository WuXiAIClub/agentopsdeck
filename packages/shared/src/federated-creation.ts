export const FEDERATION_CREATION_RUNTIMES = [
  'codex',
  'hermes',
  'claude-code',
  'antigravity',
  'ghcp',
] as const;

export type FederationCreationRuntime = (typeof FEDERATION_CREATION_RUNTIMES)[number];

const RUNTIME_SET = new Set<string>(FEDERATION_CREATION_RUNTIMES);
const ALLOWED_HOURS = new Set([0, 1, 24, 168, 720]);

export type FederationCreationPolicy = {
  enabled: boolean;
  allowedRuntimes: FederationCreationRuntime[];
  allowedProfiles?: string[] | undefined;
  maxSessionsPerDay: number;
  maxActiveSessions: number;
  autoParticipate: boolean;
  defaultShareHours: number;
};

export type FederationCreationCapabilities =
  | { enabled: false }
  | {
      enabled: true;
      runtimes: string[];
      profiles: Array<{ id: string; runtime?: string }>;
      remainingToday: number;
      maxSessionsPerDay: number;
      activeCount: number;
      maxActiveSessions: number;
      autoParticipate: boolean;
    };

export function normalizeFederationCreationPolicy(input: unknown): FederationCreationPolicy | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as Record<string, unknown>;
  if (typeof raw.enabled !== 'boolean') return undefined;
  const allowedRuntimes: FederationCreationRuntime[] = Array.isArray(raw.allowedRuntimes)
    ? [...new Set(raw.allowedRuntimes.filter((r): r is FederationCreationRuntime => typeof r === 'string' && RUNTIME_SET.has(r)))]
    : [];
  const allowedProfiles = Array.isArray(raw.allowedProfiles)
    ? [...new Set(raw.allowedProfiles.filter((p): p is string => typeof p === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(p)))]
    : undefined;
  const maxSessionsPerDay = typeof raw.maxSessionsPerDay === 'number' && Number.isFinite(raw.maxSessionsPerDay)
    ? Math.max(1, Math.min(100, Math.trunc(raw.maxSessionsPerDay)))
    : 5;
  const maxActiveSessions = typeof raw.maxActiveSessions === 'number' && Number.isFinite(raw.maxActiveSessions)
    ? Math.max(1, Math.min(50, Math.trunc(raw.maxActiveSessions)))
    : 3;
  const autoParticipate = raw.autoParticipate !== false;
  const defaultShareHours = typeof raw.defaultShareHours === 'number' && ALLOWED_HOURS.has(raw.defaultShareHours)
    ? raw.defaultShareHours
    : 0;
  return {
    enabled: raw.enabled,
    allowedRuntimes,
    ...(allowedProfiles && allowedProfiles.length ? { allowedProfiles } : {}),
    maxSessionsPerDay,
    maxActiveSessions,
    autoParticipate,
    defaultShareHours,
  };
}
