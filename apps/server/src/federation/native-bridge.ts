import { createHash } from 'node:crypto';
import type { DeckStore } from '../projection/deck-store.js';
import type { CreationProfile } from './creation.js';
import { readSessionFromDeck, type RemoteDeckReader } from './deck-reader.js';
import { identifier } from './foundation.js';
import type { IsolatedWorker } from './submissions.js';

export type NativeCreationRuntime = 'codex' | 'hermes' | 'claude-code' | 'antigravity' | 'ghcp';

const ALLOWED_RUNTIMES = new Set<NativeCreationRuntime>(['codex', 'hermes', 'claude-code', 'antigravity', 'ghcp']);
const BLOCKED_CONTROL_RE = /^\/(?:stop|compact|status|reset|clear|approve|deny|abort|kill)\b/i;

export type NativeCreationProfileConfig = {
  id: string;
  runtime: NativeCreationRuntime;
  generation?: string;
  titlePrefix?: string;
  model?: string;
  allowParticipation?: boolean;
  budget?: { payer: string; turnsPerDay: number };
};

export type NativeRichCommandInput = {
  commandId: string;
  action: 'send' | 'stop' | 'compact';
  text?: string;
  media?: unknown[];
  expectedRunId?: string;
};

export type NativeFederationBridge = {
  sendMessage(sessionKey: string, input: { commandId: string; text: string }): Promise<string>;
  sendRichCommand?(sessionKey: string, input: NativeRichCommandInput): Promise<{ ok: true; commandId: string; status?: string }>;
  fetchMedia?(sessionKey: string, messageId: string, resourceId: string, signal: AbortSignal): Promise<{ contentType: string; bytes: Uint8Array } | undefined>;
  fetchToolDetail?(sessionKey: string, messageId: string, signal: AbortSignal): Promise<{ message: unknown; updatedAt: number } | undefined>;
  createSession?(input: {
    runtime: NativeCreationRuntime;
    title?: string;
    model?: string;
    commandId: string;
  }): Promise<{ sessionKey: string }>;
  availableRuntimes?(): NativeCreationRuntime[];
  listSessions?(): Array<{
    sessionKey: string;
    title: string;
    runtime: string;
    updatedAt?: number;
  }>;
};

export function isBlockedControlCommand(text: string): boolean {
  return BLOCKED_CONTROL_RE.test(text.trim());
}

/**
 * Wraps a real local AOD session as a collaboration worker.
 * Preserves RFC §6 boundaries: prompts only (no /stop, /compact, queue management,
 * or execution approvals), idempotent commandId dispatch, and optional UTC daily budgets.
 */
export function nativeSessionWorker(
  sessionKey: string,
  bridge: Pick<NativeFederationBridge, 'sendMessage'>,
  options: { generation?: string; budget?: { payer: string; turnsPerDay: number } } = {},
): IsolatedWorker {
  const generation = createHash('sha256')
    .update(JSON.stringify(['native-session', sessionKey, options.generation ?? 'v1']))
    .digest('hex');
  return {
    generation,
    ...(options.budget ? { budget: options.budget } : {}),
    async accept(message) {
      if (isBlockedControlCommand(message.text)) {
        throw new Error('Control slash commands are not permitted for federated participants');
      }
      return bridge.sendMessage(sessionKey, { commandId: message.commandId, text: message.text });
    },
  };
}

/**
 * Exposes a real AOD runtime (e.g. codex, hermes, claude-code, antigravity)
 * as a bounded federation creation profile. Recipients cannot pick arbitrary
 * directories, host credentials, or unconfigured runtimes.
 */
export function nativeCreationProfile(
  config: NativeCreationProfileConfig,
  bridge: Pick<NativeFederationBridge, 'createSession'>,
  deck: DeckStore,
  ready: (nativeKey: string) => boolean,
  hydrate?: (nativeKey: string, signal: AbortSignal) => Promise<void>,
  remoteDeck?: RemoteDeckReader,
): CreationProfile {
  const id = identifier(config.id);
  if (!ALLOWED_RUNTIMES.has(config.runtime)) throw new Error('Unsupported native creation runtime');
  const gen = identifier(config.generation ?? 'v1');
  const revision = createHash('sha256')
    .update(JSON.stringify(['native-creation', id, config.runtime, gen, config.model ?? '']))
    .digest('hex');
  return {
    id,
    generation: revision,
    async create(command) {
      if (!bridge.createSession) throw new Error('Native session creation unavailable');
      const prefix = config.titlePrefix?.trim() || `Shared (${id})`;
      const title = `${prefix} · ${command.commandId.slice(0, 8)}`;
      const created = await bridge.createSession({
        runtime: config.runtime,
        title,
        ...(config.model ? { model: config.model } : {}),
        commandId: command.commandId,
      });
      return { commandId: command.commandId, alias: identifier(created.sessionKey) };
    },
    read: readSessionFromDeck(deck, target => target.resource.alias, ready, hydrate, remoteDeck),
  };
}

/**
 * Connects federation collaboration and creation to a live Connector surface
 * using its internal daily-credential HTTP endpoints.
 */
export function createSurfaceNativeBridge(surface: {
  readonly ready: boolean;
  app: { fetch(req: Request): Response | Promise<Response> };
  credentials: { token(kind: 'daily'): string | undefined };
  deck: DeckStore;
  runtimes?: {
    codex?: { enabled?: boolean; isSessionListReady?: () => boolean } | undefined;
    hermes?: { ready?: boolean; agents?: readonly unknown[] } | undefined;
    sdk?: {
      agents?: readonly { id: string }[] | undefined;
      claude?: { ready?: boolean } | undefined;
      antigravity?: { ready?: boolean } | undefined;
      copilot?: { ready?: boolean } | undefined;
    } | undefined;
  } | undefined;
}): NativeFederationBridge {
  const authHeader = () => {
    if (!surface.ready) throw new Error('Connector surface unavailable');
    const token = surface.credentials.token('daily');
    if (!token) throw new Error('Connector daily credential unavailable');
    return `Bearer ${token}`;
  };

  return {
    async sendMessage(sessionKey, { commandId, text }) {
      if (isBlockedControlCommand(text)) {
        throw new Error('Control slash commands are not permitted for federated participants');
      }
      const res = await surface.app.fetch(new Request(
        `http://local.invalid/api/connector/v1/sessions/${encodeURIComponent(sessionKey)}/messages`,
        {
          method: 'POST',
          headers: {
            authorization: authHeader(),
            'content-type': 'application/json',
            'idempotency-key': commandId,
          },
          body: JSON.stringify({ message: text }),
        },
      ));
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Native session dispatch failed (${res.status}): ${body.slice(0, 200)}`);
      }
      return commandId;
    },

    async sendRichCommand(sessionKey, input) {
      if (input.action === 'compact') {
        const res = await surface.app.fetch(new Request(
          `http://local.invalid/api/connector/v1/sessions/${encodeURIComponent(sessionKey)}/compact`,
          {
            method: 'POST',
            headers: {
              authorization: authHeader(),
              'content-type': 'application/json',
              'idempotency-key': input.commandId,
            },
            body: '{}',
          },
        ));
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          const err = new Error(`Native compact failed (${res.status}): ${body.slice(0, 200)}`) as Error & { status?: number };
          err.status = res.status;
          throw err;
        }
        return { ok: true as const, commandId: input.commandId, status: 'compact_requested' };
      }
      if (input.action === 'stop') {
        const res = await surface.app.fetch(new Request(
          `http://local.invalid/api/connector/v1/sessions/${encodeURIComponent(sessionKey)}/messages`,
          {
            method: 'POST',
            headers: {
              authorization: authHeader(),
              'content-type': 'application/json',
              'idempotency-key': input.commandId,
            },
            body: JSON.stringify({
              message: '/stop',
              ...(input.expectedRunId ? { expectedRunId: input.expectedRunId } : {}),
            }),
          },
        ));
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          const err = new Error(`Native stop failed (${res.status}): ${body.slice(0, 200)}`) as Error & { status?: number };
          err.status = res.status;
          throw err;
        }
        return { ok: true as const, commandId: input.commandId, status: 'interrupt_requested' };
      }
      if (isBlockedControlCommand(input.text ?? '')) {
        const err = new Error('Control slash commands are not permitted for federated participants') as Error & { status?: number };
        err.status = 403;
        throw err;
      }
      const res = await surface.app.fetch(new Request(
        `http://local.invalid/api/connector/v1/sessions/${encodeURIComponent(sessionKey)}/messages`,
        {
          method: 'POST',
          headers: {
            authorization: authHeader(),
            'content-type': 'application/json',
            'idempotency-key': input.commandId,
          },
          body: JSON.stringify({
            message: input.text ?? '',
            ...(input.media?.length ? { media: input.media } : {}),
          }),
        },
      ));
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const err = new Error(`Native send failed (${res.status}): ${body.slice(0, 200)}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      const data = await res.json().catch(() => null) as { status?: string } | null;
      return { ok: true as const, commandId: input.commandId, ...(data?.status ? { status: data.status } : {}) };
    },

    async fetchMedia(sessionKey, messageId, resourceId, signal) {
      const res = await surface.app.fetch(new Request(
        `http://local.invalid/api/connector/v1/sessions/${encodeURIComponent(sessionKey)}/messages/${encodeURIComponent(messageId)}/media/${encodeURIComponent(resourceId)}`,
        {
          method: 'GET',
          headers: { authorization: authHeader() },
          signal,
        },
      ));
      if (!res.ok) return undefined;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const contentType = res.headers.get('content-type') || 'application/octet-stream';
      return { contentType, bytes };
    },

    async fetchToolDetail(sessionKey, messageId, signal) {
      const res = await surface.app.fetch(new Request(
        `http://local.invalid/api/connector/v1/sessions/${encodeURIComponent(sessionKey)}/messages/${encodeURIComponent(messageId)}`,
        {
          method: 'GET',
          headers: { authorization: authHeader() },
          signal,
        },
      ));
      if (!res.ok) return undefined;
      const data = await res.json().catch(() => null) as { message?: unknown; updatedAt?: number } | null;
      if (!data || data.message === undefined) return undefined;
      return { message: data.message, updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : Date.now() };
    },

    async createSession({ runtime, title, model, commandId }) {
      if (!ALLOWED_RUNTIMES.has(runtime)) throw new Error('Unsupported native creation runtime');
      const payload: Record<string, string> = {};
      if (title) payload.title = title;
      if (model) payload.model = model;
      const res = await surface.app.fetch(new Request(
        `http://local.invalid/api/connector/v1/agents/${encodeURIComponent(runtime)}/sessions`,
        {
          method: 'POST',
          headers: {
            authorization: authHeader(),
            'content-type': 'application/json',
            'idempotency-key': commandId,
          },
          body: JSON.stringify(payload),
        },
      ));
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Native session creation failed (${res.status}): ${body.slice(0, 200)}`);
      }
      const data = await res.json().catch(() => null) as Record<string, unknown> | null;
      const sessionObj = data?.session as Record<string, unknown> | undefined;
      const resultObj = data?.result as Record<string, unknown> | undefined;
      const sessionKey = (typeof data?.key === 'string' && data.key)
        || (typeof data?.sessionKey === 'string' && data.sessionKey)
        || (typeof sessionObj?.key === 'string' && sessionObj.key)
        || (typeof sessionObj?.sessionKey === 'string' && sessionObj.sessionKey)
        || (typeof resultObj?.key === 'string' && resultObj.key)
        || (typeof resultObj?.sessionKey === 'string' && resultObj.sessionKey)
        || '';
      if (!sessionKey) throw new Error('Missing created sessionKey in native response');
      return { sessionKey };
    },

    availableRuntimes() {
      const available: NativeCreationRuntime[] = [];
      const rt = surface.runtimes;
      const sdkAgentIds = new Set((rt?.sdk?.agents ?? []).map(agent => agent.id));
      if (rt?.codex?.enabled) available.push('codex');
      if (rt?.hermes?.ready || (rt?.hermes?.agents?.length ?? 0) > 0) available.push('hermes');
      if (rt?.sdk?.claude?.ready || sdkAgentIds.has('claude-code')) available.push('claude-code');
      if (rt?.sdk?.antigravity?.ready || sdkAgentIds.has('antigravity')) available.push('antigravity');
      if (rt?.sdk?.copilot?.ready || sdkAgentIds.has('ghcp')) available.push('ghcp');
      return available;
    },

    listSessions() {
      const state = surface.deck.getSessionsState();
      const rows: Array<{ sessionKey: string; title: string; runtime: string; updatedAt?: number }> = [];
      for (const group of state.groups) {
        for (const s of group.sessions) {
          const ts = typeof s.lastActiveAt === 'number' ? s.lastActiveAt : undefined;
          rows.push({
            sessionKey: s.sessionKey,
            title: s.title || s.sessionKey,
            runtime: s.agentId || s.sessionKey.split(':')[0] || 'unknown',
            ...(ts !== undefined ? { updatedAt: ts } : {}),
          });
        }
      }
      rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      return rows;
    },
  };
}
