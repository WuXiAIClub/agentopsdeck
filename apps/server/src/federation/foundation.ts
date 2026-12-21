import { isNodeId } from '../connector/node-identity.js';

// Routing metadata only. Neither advertised capabilities nor mounts authorize reads.
export type Principal = Readonly<{ issuer: string; subject: string }>;
export type Binding = Readonly<{ nodeId: string; hubId: string; bindingId: string }>;
export type ResourceRef = Readonly<{ nodeId: string; kind: 'session'; alias: string }>;
export type Mount = Readonly<{ mountId: string; resource: ResourceRef }>;

/** Year 9999-12-31T23:59:59Z — safe integer sentinel for "until manually revoked" shares. */
export const PERMANENT_SHARE_UNTIL_MS = 253_402_300_799_000;
/** Allowed share durations in hours. `0` means permanent (until manually revoked). */
export const ALLOWED_SHARE_HOURS = new Set([0, 1, 24, 168, 720]);

export function shareDeadline(hours: number, now = Date.now()): number {
  if (!ALLOWED_SHARE_HOURS.has(hours)) throw new Error('Invalid share duration');
  return hours === 0 ? PERMANENT_SHARE_UNTIL_MS : now + hours * 3_600_000;
}

export function identifier(value: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(value)) throw new Error('Invalid federation identifier');
  return value;
}

export function principalKey(actor: Principal) {
  return JSON.stringify([identifier(actor.issuer), identifier(actor.subject)]);
}

export function bindingKey(binding: Binding) {
  if (!isNodeId(binding.nodeId)) throw new Error('Invalid federation node');
  return JSON.stringify([binding.nodeId, identifier(binding.hubId), identifier(binding.bindingId)]);
}

export function federationOptions(env: Readonly<Record<string, string | undefined>> = {}) {
  const enabled = env.AOD_FEDERATION_ENABLED === 'true';
  return {
    importEnabled: enabled && env.AOD_FEDERATION_IMPORT_ENABLED === 'true',
    exportEnabled: enabled && env.AOD_FEDERATION_EXPORT_ENABLED === 'true',
  };
}

export type Capabilities = Readonly<{
  protocol: 1; sessionRead: true; revocation: true; durableEvents: boolean;
}>;

export function negotiate(local: ReturnType<typeof federationOptions>, direction: 'import' | 'export',
  peer: unknown): Capabilities | undefined {
  if (!(direction === 'import' ? local.importEnabled : direction === 'export' && local.exportEnabled)) return;
  if (!peer || typeof peer !== 'object' || Array.isArray(peer)) return;
  const offer = peer as Record<string, unknown>;
  if (!['protocol', 'sessionRead', 'revocation', 'durableEvents'].every(k => Object.hasOwn(offer, k))
    || offer.protocol !== 1 || offer.sessionRead !== true || offer.revocation !== true
    || typeof offer.durableEvents !== 'boolean') return;
  return { protocol: 1, sessionRead: true, revocation: true, durableEvents: offer.durableEvents };
}
