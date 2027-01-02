import { identifier } from './foundation.js';

/** Hard protocol ceiling for transitive cross-Hub sharing (e.g. A -> B -> C is 1 reshare hop). */
export const MAX_FEDERATION_HOPS = 2;
export const DEFAULT_RESHARE_HOPS = 1;
const HOP_TIMEOUT_DECAY_MS = 1_500;
const MIN_RELAY_TIMEOUT_MS = 1_500;

export type ReshareScope = 'read_only' | 'collaborate';

export type ResharePolicy = {
  allowReshare: boolean;
  maxHops: number;
  originHubId: string;
  originNodeId: string;
  originGrantId: string;
  hopChain: string[];
  maxScope: ReshareScope;
  upstreamExpires: number;
};

export function validateHopChain(chain: readonly string[]): string[] {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const hub of chain) {
    const id = identifier(hub);
    if (seen.has(id)) throw new Error('Cycle detected in federation hop chain');
    seen.add(id);
    clean.push(id);
  }
  if (clean.length > MAX_FEDERATION_HOPS + 1) {
    throw new Error('Federation hop chain exceeds maximum depth');
  }
  return clean;
}

export function canReshareToTarget(upstream: ResharePolicy, targetHubId: string): { ok: true } | { ok: false; reason: string } {
  if (!upstream.allowReshare) return { ok: false, reason: 'reshare_disabled' };
  if (!Number.isSafeInteger(upstream.maxHops) || upstream.maxHops < 1) return { ok: false, reason: 'hop_limit_reached' };
  if (upstream.hopChain.length >= MAX_FEDERATION_HOPS + 1) return { ok: false, reason: 'max_chain_depth' };
  const target = identifier(targetHubId);
  if (target === upstream.originHubId) return { ok: false, reason: 'origin_cycle' };
  if (upstream.hopChain.includes(target)) return { ok: false, reason: 'hop_cycle' };
  return { ok: true };
}

/**
 * Computes a monotonically attenuated downstream reshare policy.
 * Never widens scope, expiry, or remaining hops, and never forwards
 * `allowFullProxy` or `allowSessionCreation`.
 */
export function attenuateDownstreamPolicy(
  upstream: ResharePolicy,
  relayHubId: string,
  targetHubId: string,
  requested: {
    expires: number;
    scope?: ReshareScope | undefined;
    allowReshare?: boolean | undefined;
    maxHops?: number | undefined;
  },
  now = Date.now(),
): ResharePolicy {
  const check = canReshareToTarget(upstream, targetHubId);
  if (!check.ok) throw new Error(`Cannot reshare: ${check.reason}`);
  const relay = identifier(relayHubId);
  if (upstream.upstreamExpires <= now) throw new Error('Upstream grant expired');
  const nextChain = validateHopChain(
    upstream.hopChain.includes(relay) ? upstream.hopChain : [...upstream.hopChain, relay],
  );
  if (nextChain.includes(identifier(targetHubId))) {
    throw new Error('Cannot reshare: hop_cycle');
  }
  const availableNextHops = Math.max(0, Math.min(upstream.maxHops - 1, MAX_FEDERATION_HOPS - 1));
  const requestedHops = requested.maxHops !== undefined ? Math.max(0, Math.trunc(requested.maxHops)) : 0;
  const maxHops = Math.min(availableNextHops, requestedHops);
  const allowReshare = requested.allowReshare === true && maxHops >= 1;
  const requestedScope: ReshareScope = requested.scope === 'collaborate' ? 'collaborate' : 'read_only';
  const maxScope: ReshareScope = upstream.maxScope === 'read_only' ? 'read_only' : requestedScope;
  const upstreamExpires = Math.min(upstream.upstreamExpires, requested.expires);
  if (!Number.isSafeInteger(upstreamExpires) || upstreamExpires <= now) {
    throw new Error('Attenuated grant expiration is invalid');
  }
  return {
    allowReshare,
    maxHops,
    originHubId: upstream.originHubId,
    originNodeId: upstream.originNodeId,
    originGrantId: upstream.originGrantId,
    hopChain: nextChain,
    maxScope,
    upstreamExpires,
  };
}

export function relayTimeoutMs(inboundTimeoutMs: number): number {
  return Math.max(MIN_RELAY_TIMEOUT_MS, Math.trunc(inboundTimeoutMs) - HOP_TIMEOUT_DECAY_MS);
}

export function formatHopAttribution(senderLabel: string | undefined, hopChain: readonly string[] | undefined): string {
  const actor = senderLabel?.trim() || 'peer';
  if (!hopChain || hopChain.length <= 1) return actor;
  const relays = hopChain.slice(1);
  return relays.length ? `${actor} via ${relays.join(' → ')}` : actor;
}

const RELAY_ALLOWED_ACTIONS = new Set([
  'meta',
  'snapshot',
  'stream',
  'detail',
  'media',
  'command',
  'submit',
  'access',
]);

/**
 * Controlled bounded-hop relay forwarder. Only allows explicit session actions
 * and propagates upstream SSE revocations immediately to downstream subscribers.
 * Never proxies `/api/federation/peer` or `/api/hub/v1/federation`.
 */
export async function relayUpstreamSessionRequest(input: {
  upstreamPolicy: ResharePolicy;
  relayHubId: string;
  downstreamHubId: string;
  upstreamGrantId: string;
  action: string;
  subPath?: string;
  inboundTimeoutMs?: number;
  signal: AbortSignal;
  dispatchUpstream: (path: string, signal: AbortSignal) => Promise<Response>;
  onRevoked?: () => void;
}): Promise<Response> {
  if (!RELAY_ALLOWED_ACTIONS.has(input.action)) {
    return new Response(null, { status: 403 });
  }
  const check = canReshareToTarget(input.upstreamPolicy, input.downstreamHubId);
  if (!check.ok || input.upstreamPolicy.upstreamExpires <= Date.now()) {
    input.onRevoked?.();
    return new Response(null, { status: 403 });
  }
  const suffix = input.subPath && /^[a-zA-Z0-9_.:/?=&%-]{1,512}$/.test(input.subPath) ? input.subPath : '';
  const path = `/sessions/${identifier(input.upstreamGrantId)}/${input.action}${suffix}`;
  const isStream = input.action === 'stream';
  const relaySignal = isStream
    ? input.signal
    : AbortSignal.any([input.signal, AbortSignal.timeout(relayTimeoutMs(input.inboundTimeoutMs ?? 8_000))]);

  const upstream = await input.dispatchUpstream(path, relaySignal);
  if (upstream.status === 404 || upstream.status === 403) {
    input.onRevoked?.();
    return new Response(null, { status: upstream.status });
  }
  if (!isStream || !upstream.ok || !upstream.body) {
    return upstream;
  }

  // Relay SSE stream while watching for upstream `event: revoked` to cascade revocation.
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read();
      if (chunk.done) {
        controller.close();
        return;
      }
      buffer = (buffer + decoder.decode(chunk.value, { stream: true })).slice(-4096);
      if (/(?:^|\n)event:\s*revoked\b/.test(buffer)) {
        input.onRevoked?.();
        controller.enqueue(chunk.value);
        controller.close();
        await reader.cancel().catch(() => undefined);
        return;
      }
      controller.enqueue(chunk.value);
    },
    async cancel() {
      await reader.cancel().catch(() => undefined);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    },
  });
}
