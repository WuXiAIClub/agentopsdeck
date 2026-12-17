/**
 * AHP (Agent Host Protocol) multi-version negotiation helper (AHP-01).
 */

export const SUPPORTED_AHP_VERSIONS = ['2026-03', '2025-11', '1.0'] as const;
export type SupportedAhpVersion = (typeof SUPPORTED_AHP_VERSIONS)[number];

export interface AhpNegotiationResult {
  negotiated: boolean;
  version?: SupportedAhpVersion;
  supported: readonly SupportedAhpVersion[];
}

export function negotiateAhpVersion(requested: readonly string[]): AhpNegotiationResult {
  const normalized = requested.map((v) => v.trim()).filter(Boolean);
  for (const candidate of SUPPORTED_AHP_VERSIONS) {
    if (normalized.includes(candidate)) {
      return { negotiated: true, version: candidate, supported: SUPPORTED_AHP_VERSIONS };
    }
  }
  return { negotiated: false, supported: SUPPORTED_AHP_VERSIONS };
}
