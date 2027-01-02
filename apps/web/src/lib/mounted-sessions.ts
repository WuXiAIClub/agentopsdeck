import type { ChatMessage, FederationCreationCapabilities, FederationCreationPolicy } from '@agentopsdeck/shared';
const root = '/api/hub/v1/federation/mounts';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
export const PERMANENT_SHARE_THRESHOLD_MS = 3_250_000_000_000;
export function isPermanentShare(expires: number): boolean {
  return expires >= PERMANENT_SHARE_THRESHOLD_MS;
}
export const ALLOWED_SHARE_HOURS = new Set([0, 1, 24, 168, 720]);
export type MountedSession = {
  kind: 'mounted';
  mountId: string;
  readOnly: true;
  label?: string;
  title?: string;
  runtime?: string;
  publisherLabel?: string;
  collaborationEnabled?: boolean;
};
export type PairedImportSource = {
  binding: string;
  nodeId: string;
  origin?: string;
  transport?: 'mtls' | 'https-signed';
  label?: string;
  dynamic?: boolean;
};
export type LocalShareableSession = { sessionKey: string; title: string; runtime: string; updatedAt?: number };
export type SharePreviewItem =
  | { sessionKey: string; shareable: false; reason: string }
  | {
    sessionKey: string; shareable: true; title: string; runtime: string; alias?: string;
    existingAccepted: boolean; existingPending: boolean; collaborationAvailable: boolean;
    scope: 'read_only' | 'collaborate';
  };
export type SharePreview = {
  binding: string; hub: string; subject: string; hours: number;
  includesHistory: boolean; excludes: string[]; items: SharePreviewItem[];
};
export type InboxInvitation = {
  binding: string; publisherLabel?: string; id: string; alias: string; expires: number;
  title?: string; runtime?: string; collaborationAvailable?: boolean;
};
export type InboxCreationOffer = {
  binding: string; publisherLabel?: string; id: string; profile: string; expires: number;
};
export type MountMeta = {
  publisher: string; publisherLabel?: string; alias: string; title?: string; runtime?: string;
  collaborationEnabled: boolean; collaborationAvailable: boolean;
};
export type PairingBundle = {
  hubId: string; subject: string;
  publisher?: { nodeId: string; origin: string; relayOrigin?: string; certificatePem: string };
  clientCertificatePem?: string;
};

const base = '/api/hub/v1/federation';
function label(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,255}$/.test(value))
    throw new Error('Invalid pairing');
  return value;
}
type Position = { cursor: number; checkpoint: string };
type Message = { sequence: number; role: 'user' | 'assistant'; text: string };
function record(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid shared response');
}
function mountId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Invalid mount');
}

export type MountedParticipation = {
  source: string;
  grant: string;
  version: number;
  budget?: { payer: string; remaining: number; turnsPerDay: number };
};

export type MountedStreamEvent =
  | {
      type: 'status';
      revision: number;
      etag: string;
      running: boolean;
      activeRunId?: string;
      capabilities: { attachments: boolean; compact: boolean; interrupt: boolean };
      participation?: MountedParticipation | null;
    }
  | {
      type: 'delta';
      revision: number;
      baseEtag: string;
      etag: string;
      unchangedCount: number;
      upsert: ChatMessage[];
      total: number;
      session: Record<string, unknown> | null;
      running: boolean;
      activeRunId?: string;
      capabilities: { attachments: boolean; compact: boolean; interrupt: boolean };
      participation?: MountedParticipation | null;
    }
  | { type: 'reset'; etag?: string }
  | { type: 'revoked' };

function parseParticipation(raw: unknown): MountedParticipation | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const state = raw as Record<string, unknown>;
  const { grant, version } = state;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return null;
  mountId(grant);
  const source = label(state.source);
  let budget: { payer: string; remaining: number; turnsPerDay: number } | undefined;
  if (state.budget !== undefined) {
    record(state.budget);
    const { payer, remaining, turnsPerDay } = state.budget;
    if (typeof remaining !== 'number' || typeof turnsPerDay !== 'number' || !Number.isSafeInteger(remaining)
      || !Number.isSafeInteger(turnsPerDay) || turnsPerDay < 1 || remaining < 0 || remaining > turnsPerDay)
      throw Error('Invalid shared budget');
    budget = { payer: label(payer), remaining, turnsPerDay };
  }
  return { source, grant, version, ...(budget ? { budget } : {}) };
}

// Create per signed-in view. No requests on construction and no persistent transcript cache.
export function mountedSessions(read: (path: string, signal: AbortSignal) => Promise<unknown>,
  epoch: () => number, enabled = false,
  write?: (path: string, signal: AbortSignal, body?: object, method?: 'POST' | 'PATCH' | 'DELETE') => Promise<unknown>,
  streamFetch?: (path: string, signal: AbortSignal) => Promise<Response>) {
  const original = epoch();
  function check(signal: AbortSignal) {
    signal.throwIfAborted();
    if (original !== epoch()) throw new DOMException('Account changed', 'AbortError');
  }
  async function get(path: string, signal: AbortSignal) {
    if (!enabled) throw new Error('Sharing disabled');
    check(signal);
    const data = await read(path, signal);
    check(signal);
    record(data);
    return data;
  }
  async function send(path: string, signal: AbortSignal, body?: object, method: 'POST' | 'PATCH' | 'DELETE' = 'POST') {
    if (!enabled || !write) throw new Error('Sharing disabled');
    check(signal);
    const response = await write(base + path, signal, body, method);
    check(signal);
    record(response);
    return response;
  }
  function buildWriter(id: string, parsed: MountedParticipation) {
    const { source, grant, version, budget } = parsed;
    return { key: JSON.stringify([id, source, grant, version, original]), source, budget,
      async receipt(requestId: string, abort: AbortSignal) {
        mountId(requestId);
        const { state } = await get(root + '/' + id + '/receipts/' + source + '/' + grant + '/' + requestId, abort);
        if (state === 'queued' || state === 'dispatching' || state === 'accepted'
          || state === 'blocked' || state === 'outcome_unknown') return state;
        throw Error('Invalid submission receipt');
      },
      async submit(text: string, requestId: string, abort: AbortSignal) {
        mountId(requestId);
        const receipt = await send('/mounts/' + id + '/submit', abort, { source, grant, version, text, requestId });
        mountId(receipt.commandId);
        mountId(receipt.messageId);
      },
      async command(
        action: 'send' | 'stop' | 'compact',
        payload: {
          text?: string;
          media?: Array<{ name: string; mimeType: string; dataUrl: string; size: number }>;
          expectedRunId?: string;
        },
        requestId: string,
        abort: AbortSignal,
      ) {
        mountId(requestId);
        return send('/mounts/' + id + '/command', abort, {
          source,
          grant,
          version,
          requestId,
          action,
          ...(payload.text !== undefined ? { text: payload.text } : {}),
          ...(payload.media?.length ? { media: payload.media } : {}),
          ...(payload.expectedRunId ? { expectedRunId: payload.expectedRunId } : {}),
        });
      },
      async updateSettings(
        payload: { title: string } | { model: string | null; thinking?: string | null },
        requestId: string,
        abort: AbortSignal,
      ) {
        mountId(requestId);
        return send('/mounts/' + id + '/settings', abort, {
          source,
          grant,
          version,
          requestId,
          payload,
        }, 'PATCH');
      } };
  }
  return {
    writerFromParticipation(id: string, participation: MountedParticipation | null) {
      mountId(id);
      return participation ? buildWriter(id, participation) : undefined;
    },
    async inbox(signal: AbortSignal) {
      const data = await get(base + '/inbox', signal);
      if (!Array.isArray(data.invitations) || !Array.isArray(data.creationOffers)) throw new Error('Invalid inbox');
      const invitations: InboxInvitation[] = data.invitations.map((row: unknown) => {
        record(row);
        mountId(row.id);
        if (typeof row.expires !== 'number' || !Number.isSafeInteger(row.expires)) throw new Error('Invalid invitation');
        return {
          binding: label(row.binding),
          ...(typeof row.publisherLabel === 'string' && row.publisherLabel ? { publisherLabel: row.publisherLabel } : {}),
          id: row.id,
          alias: label(row.alias),
          expires: row.expires,
          ...(typeof row.title === 'string' && row.title ? { title: row.title } : {}),
          ...(typeof row.runtime === 'string' && row.runtime ? { runtime: row.runtime } : {}),
          ...(row.collaborationAvailable === true ? { collaborationAvailable: true } : {}),
        };
      });
      const creationOffers: InboxCreationOffer[] = data.creationOffers.map((row: unknown) => {
        record(row);
        mountId(row.id);
        if (typeof row.expires !== 'number' || !Number.isSafeInteger(row.expires)) throw new Error('Invalid creation offer');
        return {
          binding: label(row.binding),
          ...(typeof row.publisherLabel === 'string' && row.publisherLabel ? { publisherLabel: row.publisherLabel } : {}),
          id: row.id,
          profile: label(row.profile),
          expires: row.expires,
        };
      });
      const offlineBindings = Array.isArray(data.offlineBindings) ? data.offlineBindings.map(label) : [];
      return { invitations, creationOffers, offlineBindings };
    },
    async mountMeta(id: string, signal: AbortSignal): Promise<MountMeta> {
      mountId(id);
      const data = await get(root + '/' + id + '/meta', signal);
      return {
        publisher: label(data.publisher),
        ...(typeof data.publisherLabel === 'string' && data.publisherLabel ? { publisherLabel: data.publisherLabel } : {}),
        alias: label(data.alias),
        ...(typeof data.title === 'string' && data.title ? { title: data.title } : {}),
        ...(typeof data.runtime === 'string' && data.runtime ? { runtime: data.runtime } : {}),
        collaborationEnabled: data.collaborationEnabled === true,
        collaborationAvailable: data.collaborationAvailable === true,
      };
    },
    async localSessions(signal: AbortSignal): Promise<LocalShareableSession[]> {
      const data = await get(base + '/sharing/sessions', signal);
      if (!Array.isArray(data.sessions)) throw new Error('Invalid local sessions');
      return data.sessions.map((row: unknown) => {
        record(row);
        if (typeof row.sessionKey !== 'string' || typeof row.title !== 'string' || typeof row.runtime !== 'string')
          throw new Error('Invalid local session');
        return {
          sessionKey: row.sessionKey,
          title: row.title,
          runtime: row.runtime,
          ...(typeof row.updatedAt === 'number' ? { updatedAt: row.updatedAt } : {}),
        };
      });
    },
    async previewShare(binding: string, sessionKeys: string[], hours: number, allowParticipation: boolean,
      signal: AbortSignal): Promise<SharePreview> {
      if (!ALLOWED_SHARE_HOURS.has(hours) || !sessionKeys.length) throw new Error('Invalid preview request');
      const data = await send('/sharing/preview', signal, { binding: label(binding), sessionKeys, hours, allowParticipation });
      if (!Array.isArray(data.items) || !Array.isArray(data.excludes)) throw new Error('Invalid share preview');
      return {
        binding: label(data.binding),
        hub: label(data.hub),
        subject: label(data.subject),
        hours: Number(data.hours),
        includesHistory: data.includesHistory === true,
        excludes: data.excludes.map(String),
        items: data.items as SharePreviewItem[],
      };
    },
    async offerSession(binding: string, sessionKey: string, hours: number,
      options: { alias?: string; allowParticipation?: boolean }, signal: AbortSignal) {
      if (!ALLOWED_SHARE_HOURS.has(hours)) throw new Error('Invalid duration');
      const reply = await send('/sharing/' + label(binding) + '/offer-session', signal, {
        sessionKey,
        hours,
        ...(options.alias ? { alias: options.alias } : {}),
        allowParticipation: options.allowParticipation === true,
      });
      mountId(reply.id);
      return { id: reply.id, alias: label(reply.alias) };
    },
    async pairingBundle(signal: AbortSignal): Promise<PairingBundle> {
      const data = await get(base + '/pairing/bundle', signal);
      let publisher: PairingBundle['publisher'];
      if (data.publisher && typeof data.publisher === 'object' && !Array.isArray(data.publisher)) {
        const pub = data.publisher as Record<string, unknown>;
        if (typeof pub.nodeId === 'string' && typeof pub.origin === 'string' && typeof pub.certificatePem === 'string') {
          publisher = {
            nodeId: pub.nodeId,
            origin: pub.origin,
            ...(typeof pub.relayOrigin === 'string' && pub.relayOrigin ? { relayOrigin: pub.relayOrigin } : {}),
            certificatePem: pub.certificatePem,
          };
        }
      }
      return {
        hubId: label(data.hubId),
        subject: label(data.subject),
        ...(publisher ? { publisher } : {}),
        ...(typeof data.clientCertificatePem === 'string' ? { clientCertificatePem: data.clientCertificatePem } : {}),
      };
    },
    async addRecipientPairing(input: {
      bindingId: string; hubId: string; subject: string; certificatePem: string; label?: string; allowFullProxy?: boolean;
    }, signal: AbortSignal) {
      return send('/sharing/pairing/recipients', signal, {
        bindingId: label(input.bindingId),
        hubId: label(input.hubId),
        subject: label(input.subject),
        certificatePem: input.certificatePem,
        allowFullProxy: input.allowFullProxy === true,
        ...(input.label?.trim() ? { label: input.label.trim() } : {}),
      });
    },
    async setRecipientFullProxy(binding: string, allowFullProxy: boolean, signal: AbortSignal) {
      return send('/sharing/pairing/recipients/' + label(binding) + '/proxy', signal, { allowFullProxy }, 'PATCH');
    },
    async setRecipientCreationPolicy(binding: string, policy: FederationCreationPolicy | null, signal: AbortSignal) {
      return send('/sharing/pairing/recipients/' + label(binding) + '/creation-policy', signal, { policy }, 'PATCH');
    },
    async creationCapabilities(binding: string, signal: AbortSignal): Promise<FederationCreationCapabilities> {
      const data = await get(base + '/publishers/' + label(binding) + '/creation/capabilities', signal);
      if (data.enabled !== true) return { enabled: false };
      const profiles = Array.isArray(data.profiles)
        ? data.profiles.filter((item): item is { id: string; runtime?: 'codex' | 'claude-code' | 'ghcp' | 'antigravity' | 'hermes' } =>
            !!item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string')
        : [];
      const runtimes = Array.isArray(data.runtimes)
        ? data.runtimes.filter((r): r is 'codex' | 'claude-code' | 'ghcp' | 'antigravity' | 'hermes' => typeof r === 'string')
        : [];
      return {
        enabled: true,
        runtimes,
        profiles,
        remainingToday: typeof data.remainingToday === 'number' ? data.remainingToday : 0,
        maxSessionsPerDay: typeof data.maxSessionsPerDay === 'number' ? data.maxSessionsPerDay : 0,
        activeCount: typeof data.activeCount === 'number' ? data.activeCount : 0,
        maxActiveSessions: typeof data.maxActiveSessions === 'number' ? data.maxActiveSessions : 0,
        autoParticipate: data.autoParticipate === true,
      };
    },
    async createDirectSession(binding: string, profileId: string, signal: AbortSignal, requestId = crypto.randomUUID()) {
      mountId(requestId);
      const result = await send('/publishers/' + label(binding) + '/creation/direct', signal, {
        profileId: label(profileId),
        requestId,
      });
      if (result.state === 'unknown') return undefined;
      if (result.state !== 'created') throw new Error('Invalid creation result');
      mountId(result.mountId);
      return result.mountId;
    },
    async removeRecipientPairing(binding: string, signal: AbortSignal) {
      const res = await send('/sharing/pairing/recipients/' + label(binding), signal, undefined, 'DELETE');
      if (res.removed !== true) throw new Error('Could not remove recipient pairing');
    },
    async addImportPairing(input: {
      bindingId: string; nodeId: string; origin: string; certificatePem?: string; transport?: 'mtls' | 'https-signed'; label?: string;
    }, signal: AbortSignal) {
      return send('/pairing/imports', signal, {
        bindingId: label(input.bindingId),
        nodeId: label(input.nodeId),
        origin: input.origin,
        ...(input.transport ? { transport: input.transport } : {}),
        ...(input.certificatePem !== undefined ? { certificatePem: input.certificatePem } : {}),
        ...(input.label?.trim() ? { label: input.label.trim() } : {}),
      });
    },
    async removeImportPairing(binding: string, signal: AbortSignal) {
      const res = await send('/pairing/imports/' + label(binding), signal, undefined, 'DELETE');
      if (res.removed !== true) throw new Error('Could not remove paired source');
    },
    async creationPage(before: number, signal: AbortSignal) {
      if (!Number.isSafeInteger(before) || before < 0) throw Error('Invalid cursor');
      const [config, page] = await Promise.all([
        get(base + '/sharing/creation/profiles', signal),
        get(base + '/sharing/creation/offers?before=' + before, signal),
      ]);
      if (!Array.isArray(config.profiles) || !Array.isArray(page.offers) || page.offers.length > 50
        || (page.next !== null && (typeof page.next !== 'number' || !Number.isSafeInteger(page.next)
          || page.next < 1 || (before > 0 && page.next >= before)))) throw Error('Invalid creation inventory');
      return { profiles: config.profiles.map(label), next: page.next, offers: page.offers.map((row: unknown) => {
        record(row);
        mountId(row.id);
        const { status, outcome, expires } = row;
        if ((status !== 'active' && status !== 'expired' && status !== 'revoked' && status !== 'unavailable')
          || (outcome !== 'created' && outcome !== 'unknown' && outcome !== 'unused')
          || typeof expires !== 'number' || !Number.isSafeInteger(expires)) throw Error('Invalid creation record');
        return { id: row.id, binding: label(row.binding), hub: label(row.hub), subject: label(row.subject),
          profile: label(row.profile), expires, status, outcome };
      }) };
    },
    async saveContact(peer: { binding: string; hub: string; subject: string }, group: string, signal: AbortSignal) {
      const result = await send('/sharing/contact/' + label(peer.binding), signal,
        { hub: label(peer.hub), subject: label(peer.subject), group });
      if (result.saved !== true) throw Error('Contact not saved');
    },
    async issueCreation(bindings: string[], profile: string, hours: number, signal: AbortSignal) {
      if (!bindings.length || bindings.length > 32 || new Set(bindings).size !== bindings.length
        || ![1, 24].includes(hours)) throw Error('Invalid batch');
      const data = await send('/sharing/creation/offers', signal, { bindings: bindings.map(label), profile: label(profile), hours });
      if (!Array.isArray(data.offers) || data.offers.length !== bindings.length
        || new Set(data.offers).size !== bindings.length) throw Error('Invalid creation batch');
      data.offers.forEach(mountId);
      return data.offers.length;
    },
    async revokeCreation(id: string, signal: AbortSignal) {
      mountId(id);
      if ((await send('/sharing/creation/retire/' + id, signal)).revoked !== true) throw Error('Invalid revocation');
    },
    async redeemCreation(binding: string, id: string, signal: AbortSignal) {
      mountId(id);
      // A single-use offer is also the stable request ID after refresh or a lost response.
      const result = await send('/publishers/' + label(binding) + '/creation/' + id + '/' + id, signal);
      if (result.state === 'unknown') return;
      if (result.state !== 'created') throw Error('Invalid creation result');
      mountId(result.mountId);
      return result.mountId;
    },
    async writer(id: string, signal: AbortSignal) {
      mountId(id);
      const state = await get(root + '/' + id + '/participation', signal);
      const parsed = parseParticipation(state);
      if (!parsed) return;
      return buildWriter(id, parsed);
    },
    async permission(binding: string, grant: string, signal: AbortSignal) {
      mountId(grant);
      const path = '/sharing/' + label(binding) + '/participation/' + grant;
      const { version, enabled, available } = await get(base + path, signal);
      if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0
        || typeof enabled !== 'boolean' || typeof available !== 'boolean') throw new Error('Invalid permission');
      return { enabled, available, toggle: (abort: AbortSignal) =>
        send(path + '/' + version + (enabled ? '/disable' : '/enable'), abort) };
    },
    async settings(signal: AbortSignal) {
      const [sources, targets] = await Promise.all([get(base + '/publishers', signal), get(base + '/sharing', signal)]);
      if (!Array.isArray(sources.publishers) || !Array.isArray(targets.recipients)) throw new Error('Invalid pairs');
      const recipients = targets.recipients.map((item: unknown) => {
        record(item);
        if (!Array.isArray(item.aliases) || !Array.isArray(item.shares)) throw new Error('Invalid recipient');
        return { binding: label(item.binding), hub: label(item.hub), subject: label(item.subject),
          group: typeof item.group === 'string' ? item.group : '',
          ...(item.dynamic === true ? { dynamic: true } : {}),
          ...(typeof item.label === 'string' && item.label ? { label: item.label } : {}),
          allowFullProxy: item.allowFullProxy === true,
          ...(item.creationPolicy && typeof item.creationPolicy === 'object' && !Array.isArray(item.creationPolicy)
            ? { creationPolicy: item.creationPolicy as FederationCreationPolicy }
            : {}),
          aliases: item.aliases.map(label), shares: item.shares.map((row: unknown) => {
            record(row);
            mountId(row.id);
            if (!Number.isSafeInteger(row.expires) || (row.state !== 'pending' && row.state !== 'accepted'))
              throw new Error('Invalid invitation');
            return {
              id: row.id,
              alias: label(row.alias),
              expires: Number(row.expires),
              accepted: row.state === 'accepted',
              requested: row.requested === true,
              ...(typeof row.title === 'string' && row.title ? { title: row.title } : {}),
              ...(typeof row.runtime === 'string' && row.runtime ? { runtime: row.runtime } : {}),
              ...(row.autoParticipate === true ? { autoParticipate: true } : {}),
            };
          }) };
      });
      const imports: PairedImportSource[] = Array.isArray(targets.imports)
        ? targets.imports.map((item: unknown) => {
          record(item);
          return {
            binding: label(item.binding),
            nodeId: label(item.nodeId),
            ...(typeof item.origin === 'string' && item.origin ? { origin: item.origin } : {}),
            ...(item.transport === 'https-signed' || item.transport === 'mtls' ? { transport: item.transport } : {}),
            ...(typeof item.label === 'string' && item.label ? { label: item.label } : {}),
            ...(item.dynamic === true ? { dynamic: true } : {}),
          };
        })
        : [];
      return {
        publishers: sources.publishers.map(label),
        imports,
        recipients,
        hub: label(targets.hub),
        subject: label(targets.subject),
        node: targets.node === undefined ? undefined : label(targets.node),
        ...(targets.canAddImport === true ? { canAddImport: true } : {}),
        ...(targets.canAddRecipient === true ? { canAddRecipient: true } : {}),
      };
    },
    async accept(binding: string, id: string, signal: AbortSignal) {
      mountId(id);
      const reply = await send('/publishers/' + label(binding) + '/invitations/' + id + '/accept', signal);
      mountId(reply.mountId);
      if (reply.readOnly !== true) throw new Error('Invalid mount');
      return reply.mountId;
    },
    async offer(binding: string, alias: string, hours: number, signal: AbortSignal) {
      if (![1, 24, 168].includes(hours)) throw new Error('Invalid duration');
      const reply = await send('/sharing/' + label(binding) + '/offer/' + label(alias) + '/' + hours, signal);
      mountId(reply.id);
      return reply.id;
    },
    async revoke(binding: string, id: string, signal: AbortSignal) {
      mountId(id);
      if ((await send('/sharing/' + label(binding) + '/revoke/' + id, signal)).revoked !== true)
        throw new Error('Invalid revocation');
    },
    async leave(id: string, signal: AbortSignal) {
      mountId(id);
      const { detached } = await send('/mounts/' + id + '/leave', signal);
      if (typeof detached !== 'number' || !Number.isSafeInteger(detached) || detached < 0) throw Error('Invalid leave result');
      return detached;
    },
    async disconnect(hub: string, snapshot: string[], signal: AbortSignal) {
      if ((await send('/sharing/disconnect', signal, { hub, snapshot })).disconnected !== true)
        throw Error('Disconnect unconfirmed');
    },
    async withdraw(hub: string, subject: string | null, ids: string[], signal: AbortSignal) {
      ids.forEach(mountId);
      const result = await send('/sharing/withdraw', signal, { hub, subject, ids });
      if (result.count !== ids.length) throw Error('Inventory changed');
    },
    async requestAccess(id: string, signal: AbortSignal) {
      mountId(id);
      if ((await send('/mounts/' + id + '/request-access', signal)).requested !== true) throw Error('Request failed');
    },
    async visibility(id: string, hidden: boolean, signal: AbortSignal) {
      mountId(id);
      const result = await send('/mounts/' + id + '/visibility/' + (hidden ? 'hide' : 'show'), signal);
      if (result.hidden !== hidden) throw Error('Invalid visibility');
    },
    async directory(signal: AbortSignal, after?: string, search = '', hidden = false) {
      const sessions: MountedSession[] = [];
      if (!enabled) return { sessions, cursor: undefined };
      if (after !== undefined) mountId(after);
      const params = new URLSearchParams();
      if (after) params.set('after', after);
      if (hidden) params.set('hidden', '1');
      const data = await get(root + (params.size ? '?' + params : ''), signal);
      if (!Array.isArray(data.sessions) || data.sessions.length > 50) throw new Error('Invalid directory');
      const cursor = data.cursor;
      if (cursor !== undefined) {
        mountId(cursor);
        if (after && cursor <= after) throw new Error('Invalid cursor');
      }
      let previous = after ?? '';
      for (const item of data.sessions) {
        record(item);
        mountId(item.mountId);
        if (!cursor || item.mountId <= previous || item.mountId > cursor || item.readOnly !== true)
          throw new Error('Invalid shared session');
        previous = item.mountId;
        const publisher = item.publisher ? label(item.publisher) : undefined;
        const alias = item.alias ? label(item.alias) : undefined;
        const publisherLabel = typeof item.publisherLabel === 'string' && item.publisherLabel ? item.publisherLabel : undefined;
        const sessionTitle = typeof item.title === 'string' && item.title ? item.title : undefined;
        const runtime = typeof item.runtime === 'string' && item.runtime ? item.runtime : undefined;
        const collaborationEnabled = item.collaborationEnabled === true ? true : undefined;
        const sourceName = publisherLabel ?? publisher;
        const displayLabel = sessionTitle
          ? (sourceName ? `${sessionTitle} · ${sourceName}` : sessionTitle)
          : (publisher && alias ? `${sourceName} · ${alias}` : undefined);
        const searchHaystack = [displayLabel, sessionTitle, runtime, publisherLabel, publisher, alias, previous.slice(0, 8)]
          .filter(Boolean).join(' ').toLowerCase();
        if (search && !searchHaystack.includes(search.trim().toLowerCase())) continue;
        sessions.push({
          kind: 'mounted',
          mountId: previous,
          readOnly: true,
          ...(displayLabel ? { label: displayLabel } : {}),
          ...(sessionTitle ? { title: sessionTitle } : {}),
          ...(runtime ? { runtime } : {}),
          ...(publisherLabel ? { publisherLabel } : {}),
          ...(collaborationEnabled ? { collaborationEnabled } : {}),
        });
      }
      return { sessions, cursor };
    },
    async snapshot(id: string, signal: AbortSignal, since?: string): Promise<{
      revision: number;
      etag?: string;
      unchanged?: boolean;
      session: Record<string, unknown> | null;
      messages: ChatMessage[];
      running: boolean;
      activeRunId?: string;
      capabilities: { attachments: boolean; compact: boolean; interrupt: boolean };
      participation?: MountedParticipation | null;
    }> {
      if (!enabled) throw new Error('Sharing disabled');
      mountId(id);
      const q = since && /^[a-f0-9]{16,64}$/.test(since) ? `?since=${since}` : '';
      const data = await get(root + '/' + id + '/snapshot' + q, signal);
      const caps = data.capabilities && typeof data.capabilities === 'object' ? data.capabilities as Record<string, unknown> : {};
      const capabilities = {
        attachments: caps.attachments === true,
        compact: caps.compact === true,
        interrupt: caps.interrupt !== false,
      };
      const participation = parseParticipation(data.participation);
      if (data.unchanged === true) {
        return {
          revision: typeof data.revision === 'number' ? data.revision : 0,
          ...(typeof data.etag === 'string' ? { etag: data.etag } : {}),
          unchanged: true,
          session: null,
          messages: [],
          running: data.running === true,
          ...(typeof data.activeRunId === 'string' && data.activeRunId ? { activeRunId: data.activeRunId } : {}),
          capabilities,
          ...(participation !== undefined ? { participation } : {}),
        };
      }
      if (!Array.isArray(data.messages)) throw new Error('Invalid shared snapshot');
      return {
        revision: typeof data.revision === 'number' ? data.revision : 0,
        ...(typeof data.etag === 'string' ? { etag: data.etag } : {}),
        session: data.session && typeof data.session === 'object' ? data.session as Record<string, unknown> : null,
        messages: data.messages as ChatMessage[],
        running: data.running === true,
        ...(typeof data.activeRunId === 'string' && data.activeRunId ? { activeRunId: data.activeRunId } : {}),
        capabilities,
        ...(participation !== undefined ? { participation } : {}),
      };
    },
    async stream(
      id: string,
      since: string | undefined,
      signal: AbortSignal,
      onEvent: (event: MountedStreamEvent) => void,
    ): Promise<'ended' | 'reset' | 'revoked' | 'unsupported'> {
      if (!enabled || !streamFetch) return 'unsupported';
      check(signal);
      mountId(id);
      const q = since && /^[a-f0-9]{16,64}$/.test(since) ? `?since=${since}` : '';
      const response = await streamFetch(root + '/' + id + '/stream' + q, signal);
      check(signal);
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return 'unsupported';
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        return 'revoked';
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Stream unavailable (${response.status})`);
      }
      const ct = response.headers.get('content-type') ?? '';
      if (!ct.toLowerCase().startsWith('text/event-stream')) {
        await response.body.cancel().catch(() => undefined);
        return 'unsupported';
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          check(signal);
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!block || block.startsWith(':')) continue;
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            if (eventName === 'revoked') {
              onEvent({ type: 'revoked' });
              return 'revoked';
            }
            if (eventName === 'reset') {
              let etag: string | undefined;
              if (dataLines.length) {
                try {
                  const parsed = JSON.parse(dataLines.join('\n')) as { etag?: unknown };
                  if (typeof parsed.etag === 'string') etag = parsed.etag;
                } catch { /* ignore */ }
              }
              onEvent(etag ? { type: 'reset', etag } : { type: 'reset' });
              return 'reset';
            }
            if (!dataLines.length) continue;
            const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
            const caps = parsed.capabilities && typeof parsed.capabilities === 'object'
              ? parsed.capabilities as Record<string, unknown>
              : {};
            const capabilities = {
              attachments: caps.attachments === true,
              compact: caps.compact === true,
              interrupt: caps.interrupt !== false,
            };
            const participation = parseParticipation(parsed.participation);
            if (eventName === 'status' && typeof parsed.etag === 'string') {
              onEvent({
                type: 'status',
                revision: typeof parsed.revision === 'number' ? parsed.revision : 0,
                etag: parsed.etag,
                running: parsed.running === true,
                ...(typeof parsed.activeRunId === 'string' && parsed.activeRunId ? { activeRunId: parsed.activeRunId } : {}),
                capabilities,
                ...(participation !== undefined ? { participation } : {}),
              });
            } else if (
              eventName === 'delta'
              && typeof parsed.baseEtag === 'string'
              && typeof parsed.etag === 'string'
              && typeof parsed.unchangedCount === 'number'
              && Array.isArray(parsed.upsert)
            ) {
              onEvent({
                type: 'delta',
                revision: typeof parsed.revision === 'number' ? parsed.revision : 0,
                baseEtag: parsed.baseEtag,
                etag: parsed.etag,
                unchangedCount: parsed.unchangedCount,
                upsert: parsed.upsert as ChatMessage[],
                total: typeof parsed.total === 'number' ? parsed.total : parsed.unchangedCount + parsed.upsert.length,
                session: parsed.session && typeof parsed.session === 'object' ? parsed.session as Record<string, unknown> : null,
                running: parsed.running === true,
                ...(typeof parsed.activeRunId === 'string' && parsed.activeRunId ? { activeRunId: parsed.activeRunId } : {}),
                capabilities,
                ...(participation !== undefined ? { participation } : {}),
              });
            }
          }
        }
        return 'ended';
      } finally {
        reader.cancel().catch(() => undefined);
      }
    },
    async models(id: string, signal: AbortSignal): Promise<{
      supported: boolean;
      runtime: string;
      supportsThinking: boolean;
      models: Array<{ id: string; label: string }>;
      currentModel: string | null;
      modelOverride: string | null;
      currentThinking: string | null;
    }> {
      if (!enabled) throw new Error('Sharing disabled');
      mountId(id);
      const data = await get(root + '/' + id + '/models', signal);
      const models = Array.isArray(data.models)
        ? data.models.filter((m): m is { id: string; label: string } =>
            !!m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string' && typeof (m as { label?: unknown }).label === 'string')
        : [];
      return {
        supported: data.supported === true,
        runtime: typeof data.runtime === 'string' ? data.runtime : '',
        supportsThinking: data.supportsThinking === true,
        models,
        currentModel: typeof data.currentModel === 'string' ? data.currentModel : null,
        modelOverride: typeof data.modelOverride === 'string' ? data.modelOverride : null,
        currentThinking: typeof data.currentThinking === 'string' ? data.currentThinking : null,
      };
    },
    async resource(id: string, kind: 'token-usage' | 'files' | 'skills' | 'goal' | 'guidance' | 'interactions' | 'automation', query: string | undefined, signal: AbortSignal): Promise<Record<string, unknown>> {
      if (!enabled) throw new Error('Sharing disabled');
      mountId(id);
      const q = query && /^\?[a-zA-Z0-9_=&.%-]{0,512}$/.test(query) ? query : '';
      return get(root + '/' + id + '/resource/' + kind + q, signal);
    },
    async toolDetail(id: string, messageId: string, signal: AbortSignal): Promise<{ message: ChatMessage; updatedAt: number }> {
      if (!enabled) throw new Error('Sharing disabled');
      mountId(id);
      const data = await get(root + '/' + id + '/detail/' + encodeURIComponent(messageId), signal);
      if (!data.message || typeof data.message !== 'object') throw new Error('Invalid tool detail');
      return {
        message: data.message as ChatMessage,
        updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : Date.now(),
      };
    },
    async messages(id: string, signal: AbortSignal, position?: Position, wait = false) {
      if (!enabled) throw new Error('Sharing disabled');
      mountId(id);
      if (position && (!Number.isSafeInteger(position.cursor) || position.cursor < 0 || !digest.test(position.checkpoint)))
        throw new Error('Invalid position');
      const query = position ? '?after=' + position.cursor + '&checkpoint=' + position.checkpoint + (wait ? '&wait=1' : '') : '';
      const data = await get(root + '/' + id + '/messages' + query, signal);
      if (!Array.isArray(data.messages) || data.messages.length > 50 || typeof data.checkpoint !== 'string'
        || !digest.test(data.checkpoint)) throw new Error('Invalid shared page');
      let cursor = position?.cursor ?? 0;
      const messages: Message[] = [];
      for (const row of data.messages) {
        record(row);
        if (row.sequence !== ++cursor || !Number.isSafeInteger(cursor) || typeof row.text !== 'string'
          || (row.role !== 'user' && row.role !== 'assistant')) throw new Error('Invalid shared message');
        messages.push({ sequence: cursor, role: row.role, text: row.text });
      }
      if (data.cursor !== cursor) throw new Error('Invalid cursor');
      return { messages, cursor, checkpoint: data.checkpoint };
    },
  };
}
