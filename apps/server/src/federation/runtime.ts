import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { createSecureContext } from 'node:tls';
import type { ServerConfig } from '../config.js';
import type { DeckStore } from '../projection/deck-store.js';
import { ALLOWED_SHARE_HOURS, PERMANENT_SHARE_UNTIL_MS, bindingKey, identifier, principalKey, shareDeadline } from './foundation.js';
import {
  normalizeFederationCreationPolicy,
  type FederationCreationCapabilities,
  type FederationCreationPolicy,
} from '@agentopsdeck/shared';
import { Invitations, type Recipient } from './invitations.js';
import { PublishedSessions, deckReader, type RemoteDeckReader } from './deck-reader.js';
import { ReadAuthority, type ReadTarget } from './read-authority.js';
import { MountStore } from './mount-store.js';
import { Layouts, shape } from './layouts.js';
import { decodeHubSessionId, encodeHubSessionId } from '../hub/session-id.js';
import { TurnAuthorizationError } from '../commands/turn-queue.js';
import { createPeerRouteRegistry, createPeerSignatureVerifier, handleSignedPeerHttp, httpsSignedDispatch, peerDispatch, peerServer } from './peer-transport.js';
import { createPublicationHandler, renewShares } from './peer-service.js';
import { FederationNotebookMountStore, FederationNotebookStore } from './notebooks.js';
import { NotebookChangeBus, createNotebookPeerHandlers } from './notebook-handlers.js';
import {
  MAX_FEDERATION_HOPS,
  attenuateDownstreamPolicy,
  relayUpstreamSessionRequest,
  type ResharePolicy,
} from './reshare-policy.js';
import type { NotebookManagement } from './notebook-member-http.js';
import { MAX_LEASE_MS } from './read-authority.js';
import type { ImportManagement, ImportPeer, Management } from './member-http.js';
import { isolatedExecution } from './isolated-execution.js';
import { CreationOffers, type CreationProfile } from './creation.js';
import { socketProfile, socketWorker, type SocketProfile } from './creation-socket.js';
import { DynamicPairingStore, recipientFromDynamic, type PeerTransportMode } from './pairing.js';
import { FederationAuditLog, attachFederationOrigins } from './audit.js';
import {
  nativeCreationProfile,
  nativeSessionWorker,
  type NativeCreationProfileConfig,
  type NativeFederationBridge,
} from './native-bridge.js';

import { normalizeAllowedHubProxyPath, normalizeScopedHubProxyPath } from './hub-proxy-path.js';

export { isAllowedHubProxyPath, normalizeAllowedHubProxyPath, normalizeScopedHubProxyPath } from './hub-proxy-path.js';

export type HubProxyHandler = (input: {
  method: string;
  path: string;
  contentType?: string;
  ifNoneMatch?: string;
  historyDelta?: '1';
  notebookFormat?: 'styled-markdown-v2';
  body?: Uint8Array;
  signal: AbortSignal;
}) => Promise<{ status: number; contentType: string; body: Uint8Array; headers?: Record<string, string> }>;

export type LocalPublication = {
  nodeId: string;
  connectionId: string;
  deck: DeckStore;
  ready(key: string): boolean;
  hydrate?(key: string, signal: AbortSignal): Promise<void>;
  remoteDeck?: RemoteDeckReader;
  nativeBridge?: NativeFederationBridge;
  hubProxy?: HubProxyHandler;
  standalone?: boolean;
  isolatedExecution?: ReturnType<typeof isolatedExecution>;
  creationProfiles?: readonly CreationProfile[];
};

type Identity = { cert: string; key: string; ca: string };
type Pair = { bindingId: string; subject: string; certificate: string };
type Settings = {
  setup?: boolean;
  clientIdentity?: Identity;
  imports?: (Pair & Identity & { origin: string; nodeId: string })[];
  publication?: Identity & {
    host: string;
    port: number;
    publicOrigin?: string;
    relayOrigin?: string;
    allowNativeCollaboration?: boolean;
    allowNativeCreation?: boolean;
    defaultBudget?: { payer: string; turnsPerDay: number };
    offers?: { id: string; binding: string; alias: string; expires: number }[];
    creationProfiles?: (SocketProfile & { allowParticipation?: boolean })[];
    nativeCreationProfiles?: NativeCreationProfileConfig[];
    executionProfiles?: (SocketProfile & { sessionKey: string; budget?: { payer: string; turnsPerDay: number } })[];
    recipients?: (Pair & { hubId: string; sessions?: Record<string, string>; allowFullProxy?: boolean })[];
  };
};

function file(path: string) {
  if (!isAbsolute(path)) throw Error('Absolute federation path required');
  return readFileSync(path);
}
function identity(row: Identity) {
  const value = { cert: file(row.cert), key: file(row.key), ca: file(row.ca) };
  createSecureContext(value);
  return value;
}
function segment(name: string) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/.test(identifier(name))) throw Error('Invalid pairing label');
  return name;
}
function recipient(row: Pair, nodeId: string, hubId: string): Recipient {
  const binding = { nodeId, hubId, bindingId: segment(row.bindingId) };
  bindingKey(binding);
  return { binding, actor: { issuer: hubId, subject: identifier(row.subject) } };
}

type RouteEntry = {
  recipient: Recipient;
  certificate: Buffer;
  aliases: string[];
  dynamic?: boolean;
  label?: string;
  allowFullProxy: boolean;
  creationPolicy?: FederationCreationPolicy;
};

function preparePublisher(db: DatabaseSync, config: NonNullable<Settings['publication']>, source: LocalPublication,
  pairingStore: DynamicPairingStore, relayOrigin?: string,
  relayDeps?: { mounts: MountStore; peers: readonly ImportPeer[]; localHubId: string }) {
  if (!isIP(config.host) || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
    throw Error('Invalid publication listener');
  const invites = new Invitations(db);
  const owner = new ReadAuthority(db, source.nodeId);
  const aliases = new PublishedSessions(db);
  const layouts = new Layouts(db);
  const notebookStore = new FederationNotebookStore(db);
  const notebookChangeBus = new NotebookChangeBus();

  const staticRoutes: RouteEntry[] = (config.recipients ?? []).map(row => {
    const peer = recipient(row, source.nodeId, row.hubId);
    owner.bind(peer.binding);
    const sessions = row.sessions ?? {};
    if (Array.isArray(sessions) || typeof sessions !== 'object') throw Error('Invalid publication');
    for (const [alias, key] of Object.entries(sessions)) {
      if (typeof key !== 'string') throw Error('Invalid session key');
      aliases.publish(peer.binding, segment(alias), key);
    }
    const allAliases = aliases.list(peer.binding).map(item => item.alias);
    return { recipient: peer, certificate: file(row.certificate), aliases: allAliases, allowFullProxy: row.allowFullProxy === true };
  });

  const routes: RouteEntry[] = [...staticRoutes];
  const byId = new Map<string, RouteEntry>();
  for (const row of staticRoutes) {
    if (byId.has(row.recipient.binding.bindingId)) throw Error('Invalid publication pairs');
    byId.set(row.recipient.binding.bindingId, row);
  }

  for (const dyn of pairingStore.listRecipients()) {
    if (byId.has(dyn.bindingId)) continue;
    const { recipient: peer, certificate } = recipientFromDynamic(dyn, source.nodeId);
    owner.bind(peer.binding);
    const entry: RouteEntry = {
      recipient: peer,
      certificate,
      aliases: aliases.list(peer.binding).map(item => item.alias),
      dynamic: true,
      allowFullProxy: dyn.allowFullProxy,
      ...(dyn.creationPolicy ? { creationPolicy: dyn.creationPolicy } : {}),
      ...(dyn.label ? { label: dyn.label } : {}),
    };
    routes.push(entry);
    byId.set(dyn.bindingId, entry);
  }

  if (source.standalone) {
    if (!routes.length) throw Error('Invalid publication pairs');
    if (!Array.isArray(config.offers) || config.creationProfiles?.length) throw Error('Read-only connector offers required');
    new Invitations(db).reconcile(config.offers.map(entry => {
      const route = byId.get(entry.binding);
      if (!route?.aliases.includes(entry.alias)) throw Error('Unknown connector offer');
      return { ...entry, peer: route.recipient };
    }));
  }

  const syncRouteAliases = (route: RouteEntry) => {
    const names = aliases.list(route.recipient.binding).map(item => item.alias);
    route.aliases.length = 0;
    route.aliases.push(...names);
  };

  const workers = new Map<string, ReturnType<typeof socketWorker>>();
  const endpoints = new Set<string>();
  const limits = new Map<string, number>();
  let defaultBudget: { payer: string; turnsPerDay: number } | undefined;
  if (config.defaultBudget !== undefined) {
    const { payer, turnsPerDay } = config.defaultBudget;
    if (!Number.isSafeInteger(turnsPerDay) || turnsPerDay < 1) throw Error('Invalid daily turn budget');
    limits.set(segment(payer), turnsPerDay);
    defaultBudget = { payer, turnsPerDay };
  }
  for (const profile of config.executionProfiles ?? []) {
    const { sessionKey } = profile;
    if (source.standalone || source.isolatedExecution || workers.has(sessionKey)
      || !routes.some(r => r.aliases.some(alias => aliases.resolve(r.recipient.binding, alias) === sessionKey)))
      throw Error('Invalid isolated session binding');
    const worker = socketWorker(profile);
    if (profile.budget !== undefined) {
      const { payer, turnsPerDay } = profile.budget;
      if (!Number.isSafeInteger(turnsPerDay) || turnsPerDay < 1
        || (limits.has(payer) && limits.get(payer) !== turnsPerDay)) throw Error('Invalid daily turn budget');
      limits.set(segment(payer), turnsPerDay);
      worker.budget = { payer, turnsPerDay };
    }
    if (endpoints.has(worker.generation)) throw Error('Duplicate isolated endpoint');
    endpoints.add(worker.generation);
    workers.set(sessionKey, worker);
  }

  const nativeCreationConfigs: NativeCreationProfileConfig[] = [];
  if (!source.standalone && source.nativeBridge?.createSession) {
    if (config.nativeCreationProfiles !== undefined) {
      nativeCreationConfigs.push(...config.nativeCreationProfiles);
    } else if (config.allowNativeCreation !== false) {
      for (const rt of source.nativeBridge.availableRuntimes?.() ?? []) {
        nativeCreationConfigs.push({
          id: `native-${rt}`,
          runtime: rt,
          generation: 'v1',
          allowParticipation: true,
          ...(defaultBudget ? { budget: defaultBudget } : {}),
        });
      }
    }
  }
  const nativeCreationProfiles = nativeCreationConfigs.map(cfg =>
    nativeCreationProfile(cfg, source.nativeBridge!, source.deck, source.ready, source.hydrate, source.remoteDeck));
  const nativeCreationWritable = new Map(
    nativeCreationConfigs.filter(cfg => cfg.allowParticipation !== false).map(cfg => [cfg.id, cfg]),
  );

  const writable = new Map((config.creationProfiles ?? []).filter(p => p.allowParticipation === true)
    .map(p => [p.id, p]));
  if (writable.size && source.isolatedExecution) throw Error('Ambiguous execution provider');

  function createdWorker(key: string) {
    if (!key.startsWith('created:')) return;
    const grant = key.slice(8);
    const row = db.prepare("SELECT binding,actor FROM federation_invitations WHERE id=? AND state='accepted'").get(grant);
    const peer = row && routes.find(r => bindingKey(r.recipient.binding) === row.binding
      && principalKey(r.recipient.actor) === row.actor)?.recipient;
    if (!peer) return;
    const access = creation?.access(peer, grant);
    if (!access) return;
    const sockProfile = writable.get(access.profile);
    if (sockProfile) return socketWorker(sockProfile, access.native);
    const natCfg = nativeCreationWritable.get(access.profile);
    if (natCfg && source.nativeBridge) {
      return nativeSessionWorker(access.native, source.nativeBridge, {
        generation: natCfg.generation ?? 'v1',
        ...(natCfg.budget ? { budget: natCfg.budget } : defaultBudget ? { budget: defaultBudget } : {}),
      });
    }
  }

  const hasNativeCollab = !source.standalone && !source.isolatedExecution && !!source.nativeBridge
    && (config.allowNativeCollaboration === true
      || (config.allowNativeCollaboration !== false && config.executionProfiles === undefined));
  const nativeWorkerFor = (sessionKey: string) => {
    if (!hasNativeCollab || !source.nativeBridge || sessionKey.startsWith('created:')) return undefined;
    if (!source.deck.getSession(sessionKey)) return undefined;
    return nativeSessionWorker(sessionKey, source.nativeBridge, defaultBudget ? { budget: defaultBudget } : {});
  };

  const factory = source.isolatedExecution ?? (workers.size || writable.size || hasNativeCollab
    ? isolatedExecution(
      source.nodeId,
      key => workers.get(key) ?? createdWorker(key) ?? nativeWorkerFor(key),
      t => 'created:' + t.grantId,
    )
    : undefined);

  const execution = factory?.(db, aliases, target => {
    const route = byId.get(target.binding.bindingId);
    return !!route && (target.resource.alias === 'created-' + target.grantId
      ? !!creation?.access(route.recipient, target.grantId) : !!aliases.resolve(route.recipient.binding, target.resource.alias))
      && bindingKey(route.recipient.binding) === bindingKey(target.binding)
      && principalKey(route.recipient.actor) === principalKey(target.actor)
      && invites.deadline(target.grantId, route.recipient) > Date.now();
  });

  const hasCreationHistory = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='federation_creation'").get();
  const profiles = [
    ...(source.creationProfiles ?? []),
    ...(config.creationProfiles ?? []).map(socketProfile),
    ...nativeCreationProfiles,
  ];
  if (profiles.some(p => !p.read || segment(p.id) !== p.id)) throw Error('Incomplete creation profile');

  const connected = (peer: Recipient) => !!db.prepare('SELECT 1 FROM federation_bindings WHERE id=? AND retired=0')
    .get(bindingKey(peer.binding));

  const creation = profiles.length || hasCreationHistory ? new CreationOffers(db, source.nodeId, profiles,
    peer => {
      const current = byId.get(peer.binding.bindingId)?.recipient;
      return !!current && bindingKey(current.binding) === bindingKey(peer.binding)
        && principalKey(current.actor) === principalKey(peer.actor)
        && connected(peer);
    }) : undefined;

  db.exec('CREATE TABLE IF NOT EXISTS federation_contacts (identity TEXT PRIMARY KEY, category TEXT NOT NULL)');
  const contactKey = (ownerId: string, peer: Recipient) =>
    JSON.stringify([ownerId, bindingKey(peer.binding), principalKey(peer.actor)]);
  const lookup = db.prepare('SELECT category FROM federation_contacts WHERE identity=?');
  const audit = new FederationAuditLog(db);
  db.exec('CREATE TABLE IF NOT EXISTS federation_requests (grant_id TEXT PRIMARY KEY)');
  db.exec('CREATE TABLE IF NOT EXISTS federation_auto_participate (grant_id TEXT PRIMARY KEY)');
  db.exec(`CREATE TRIGGER IF NOT EXISTS federation_clear_requests AFTER UPDATE OF state ON federation_invitations
    WHEN NEW.state='retired' BEGIN
      DELETE FROM federation_requests WHERE grant_id=NEW.id;
      DELETE FROM federation_auto_participate WHERE grant_id=NEW.id;
    END;`);
  const requested = db.prepare('SELECT 1 FROM federation_requests WHERE grant_id=?');
  const autoParticipate = db.prepare('SELECT 1 FROM federation_auto_participate WHERE grant_id=?');

  const liveRoutes = () => routes.filter(row => connected(row.recipient));
  for (const { recipient: r } of routes) if (!connected(r)) byId.delete(r.binding.bindingId);

  const registry = createPeerRouteRegistry(liveRoutes().map(r => ({ recipient: r.recipient, certificate: r.certificate })));
  const serverCertPem = file(config.cert).toString('utf8');
  const publicOrigin = config.publicOrigin ?? `https://${config.host}:${config.port}`;

  const approved = (id: string) => {
    const row = db.prepare("SELECT binding,actor,alias,until_ms FROM federation_invitations WHERE id=? AND state!='retired'").get(id);
    if (!row) return;
    const route = routes.find(r => bindingKey(r.recipient.binding) === row.binding && principalKey(r.recipient.actor) === row.actor);
    if (!route || !connected(route.recipient)) return;
    if (row.alias === 'created-' + id) return creation?.access(route.recipient, id)?.expires;
    if (aliases.resolve(route.recipient.binding, String(row.alias))) return Number(row.until_ms);
  };

  const sessionMeta = (peer: Recipient, alias: string, grantId?: string) => {
    const sourceEntry = aliases.sourceOf(peer.binding, alias);
    if (sourceEntry?.kind === 'mount') {
      const provenance = relayDeps?.mounts.provenance(sourceEntry.mountId);
      return {
        title: alias.slice(0, 200),
        runtime: 'federated',
        collaborationAvailable: provenance?.maxScope === 'collaborate',
      };
    }
    let key: string | undefined;
    if (grantId && alias === 'created-' + grantId) {
      key = creation?.access(peer, grantId)?.native;
    } else {
      key = aliases.resolve(peer.binding, alias);
    }
    const session = key ? source.deck.getSession(key) : undefined;
    const collabAvail = !!(execution && key && (workers.has(key) || !!nativeWorkerFor(key)
      || (grantId && alias === 'created-' + grantId && !!createdWorker('created:' + grantId))));
    return {
      ...(session?.title ? { title: session.title.slice(0, 200) } : {}),
      ...(session?.agentId ? { runtime: session.agentId.slice(0, 64) } : key ? { runtime: key.split(':')[0] } : {}),
      collaborationAvailable: collabAvail,
    };
  };

  const localSessionsList = () => {
    if (source.nativeBridge?.listSessions) return source.nativeBridge.listSessions();
    const state = source.deck.getSessionsState();
    const list: Array<{ sessionKey: string; title: string; runtime: string; updatedAt?: number }> = [];
    for (const group of state.groups) {
      for (const s of group.sessions) {
        const ts = typeof s.lastActiveAt === 'number' ? s.lastActiveAt : undefined;
        list.push({
          sessionKey: s.sessionKey,
          title: s.title || s.sessionKey,
          runtime: s.agentId || s.sessionKey.split(':')[0] || 'unknown',
          ...(ts !== undefined ? { updatedAt: ts } : {}),
        });
      }
    }
    list.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return list;
  };

  const management: Management = {
    disconnect(hub, snapshot) {
      const affected = liveRoutes().filter(row => row.recipient.actor.issuer === hub);
      const keys = affected.map(({ recipient: r }) => JSON.stringify([r.binding.bindingId, r.actor.subject]));
      if (!keys.length || JSON.stringify(keys.sort()) !== JSON.stringify(snapshot.sort())) return false;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const { recipient: r } of affected) {
          creation?.disconnect(r);
          for (const row of invites.active(r)) invites.retire(row.id);
          owner.retire(r.binding);
          pairingStore.removeRecipient(r.binding.bindingId);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      for (const { recipient: r } of affected) {
        byId.delete(r.binding.bindingId);
        registry.removeByBinding(r.binding.bindingId);
        const idx = routes.findIndex(item => item.recipient.binding.bindingId === r.binding.bindingId);
        if (idx !== -1) routes.splice(idx, 1);
      }
      return true;
    },
    withdraw(hub, subject, ids) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = routes.flatMap(({ recipient: r }) => r.actor.issuer === hub &&
          (subject === null || r.actor.subject === subject)
          ? invites.active(r).map(({ id }) => ({ id, recipient: r })) : []);
        const expected = new Set(ids);
        if (expected.size !== ids.length || rows.length !== ids.length || rows.some(row => !expected.has(row.id))) {
          db.exec('ROLLBACK');
          return false;
        }
        for (const { id, recipient: r } of rows) {
          owner.revoke(r.binding, id);
          if (!invites.retire(id)) throw Error('Invitation changed');
        }
        db.exec('COMMIT');
        return true;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    contact(ownerId, binding, hub, subject, group) {
      const peer = byId.get(binding)?.recipient;
      if (!peer || peer.actor.issuer !== hub || peer.actor.subject !== subject) return false;
      const key = contactKey(ownerId, peer);
      if (group) db.prepare('INSERT OR REPLACE INTO federation_contacts VALUES (?,?)').run(key, group);
      else db.prepare('DELETE FROM federation_contacts WHERE identity=?').run(key);
      return true;
    },
    profiles: () => profiles.map(p => p.id),
    creationInventory: before => creation?.inventory(before) ?? { offers: [], next: null },
    createOffers(bindings, profile, hours) {
      if (!creation || !profiles.some(p => p.id === profile)) return;
      const recipients = bindings.map(id => byId.get(id)?.recipient);
      if (recipients.some(peer => !peer)) return;
      return creation.offer(recipients as Recipient[], profile, Date.now() + hours * 3600000);
    },
    revokeCreation(id) {
      if (!creation?.revoke(id)) return false;
      invites.retire(id);
      return true;
    },
    participation(binding, id, change) {
      const peer = byId.get(binding)?.recipient;
      if (!peer || !/^[a-f0-9-]{36}$/.test(id) || (approved(id) ?? 0) <= Date.now()
        || invites.deadline(id, peer) <= Date.now()) return;
      const target = owner.resolve(peer.binding, peer.actor, id);
      if (!target) return;
      if (!execution) return change ? undefined : { version: 0, enabled: false, available: false };
      if (change && !execution.policy.set(target, change.expected, change.enabled)) return 'conflict';
      if (change) db.prepare('DELETE FROM federation_requests WHERE grant_id=?').run(id);
      return execution.policy.status(target);
    },
    layoutStatus: () => liveRoutes().map(({ recipient: peer, label }) => {
      const published = aliases.list(peer.binding);
      return {
        binding: peer.binding.bindingId,
        ...(label ? { label } : {}),
        sessions: published.map(({ sessionKey }) => encodeHubSessionId(source.connectionId, sessionKey)),
        layouts: layouts.list(peer).map(({ id, revision, name }) => ({ id, revision, ...(name ? { name } : {}) })),
      };
    }),
    publish(binding, id, revision, input, name) {
      const route = byId.get(binding);
      if (!route) return;
      const peer = route.recipient;
      const published = aliases.list(peer.binding);
      const content = input === null ? null : shape(input, ref =>
        published.find(item => encodeHubSessionId(source.connectionId, item.sessionKey) === ref)?.alias ?? null);
      return layouts.publish(peer, id, revision, content, name);
    },
    shareDeck(binding, input) {
      const route = byId.get(binding);
      if (!route || !ALLOWED_SHARE_HOURS.has(input.hours)) return;
      const peer = route.recipient;
      const deadline = shareDeadline(input.hours);
      const active = invites.active(peer);
      const resolveLocalSessionKey = (ref: string): string | null => {
        if (source.deck.getSession(ref)) return ref;
        const decoded = decodeHubSessionId(ref);
        if (decoded && decoded.connectionId === source.connectionId && source.deck.getSession(decoded.remoteSessionKey)) {
          return decoded.remoteSessionKey;
        }
        return null;
      };
      const resolvedKeys: string[] = [];
      const skippedRefs: string[] = [];
      const keyToAlias = new Map<string, string>();
      const prepared = shape(input.content, ref => {
        const localKey = resolveLocalSessionKey(ref);
        if (!localKey) {
          if (!skippedRefs.includes(ref)) skippedRefs.push(ref);
          return null;
        }
        if (!keyToAlias.has(localKey)) {
          resolvedKeys.push(localKey);
          keyToAlias.set(localKey, '');
        }
        return localKey;
      });
      let grantedCount = 0;
      let reusedCount = 0;
      const grants: Array<{ id: string; alias: string; sessionKey: string; state: 'pending' | 'accepted' }> = [];
      let saved: ReturnType<Layouts['publish']>;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const sessionKey of resolvedKeys) {
          const alias = aliases.publishDynamic(peer.binding, sessionKey);
          keyToAlias.set(sessionKey, alias);
          const existing = active
            .filter(row => row.alias === alias && row.expires >= deadline)
            .sort((a, b) => (a.state === 'accepted' ? 0 : 1) - (b.state === 'accepted' ? 0 : 1))[0];
          if (existing) {
            reusedCount++;
            if (input.allowParticipation && execution) {
              if (existing.state === 'accepted') {
                const target = owner.resolve(peer.binding, peer.actor, existing.id);
                if (target) {
                  const st = execution.policy.status(target);
                  if (st.available && !st.enabled) {
                    execution.policy.set(target, st.version, true);
                    db.prepare('DELETE FROM federation_requests WHERE grant_id=?').run(existing.id);
                  }
                }
              } else {
                db.prepare('INSERT OR IGNORE INTO federation_auto_participate VALUES (?)').run(existing.id);
              }
            }
            grants.push({ id: existing.id, alias, sessionKey, state: existing.state });
          } else {
            const id = invites.offer(peer, alias, deadline);
            grantedCount++;
            if (input.allowParticipation && execution) {
              db.prepare('INSERT OR IGNORE INTO federation_auto_participate VALUES (?)').run(id);
            }
            grants.push({ id, alias, sessionKey, state: 'pending' });
          }
        }
        const layoutContent = shape(prepared, localKey => keyToAlias.get(localKey) ?? null);
        saved = layouts.publish(peer, input.id ?? 'new', input.revision ?? 0, layoutContent, input.name);
        if (!saved) {
          db.exec('ROLLBACK');
          return;
        }
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
      syncRouteAliases(route);
      return { ...saved, grantedCount, reusedCount, grants, ...(skippedRefs.length ? { skippedRefs } : {}) };
    },
    list: ownerId => liveRoutes().map(route => {
      syncRouteAliases(route);
      const { recipient: peer } = route;
      const groupRow = lookup.get(contactKey(ownerId, peer))?.category;
      const group = typeof groupRow === 'string' && groupRow ? groupRow : undefined;
      return {
        ...(group !== undefined ? { group } : {}),
        binding: peer.binding.bindingId,
        hub: peer.actor.issuer,
        subject: peer.actor.subject,
        ...(route.dynamic ? { dynamic: true } : {}),
        ...(route.label ? { label: route.label } : {}),
        allowFullProxy: route.allowFullProxy,
        ...(route.creationPolicy ? { creationPolicy: route.creationPolicy } : {}),
        aliases: [...route.aliases],
        shares: invites.active(peer).map(row => {
          const meta = sessionMeta(peer, row.alias, row.id);
          return {
            ...row,
            ...(meta?.title ? { title: meta.title } : {}),
            ...(meta?.runtime ? { runtime: meta.runtime } : {}),
            ...(requested.get(row.id) ? { requested: true } : {}),
            ...(autoParticipate.get(row.id) ? { autoParticipate: true } : {}),
          };
        }),
      };
    }),
    localSessions: () => localSessionsList(),
    previewShare(binding, sessionKeys, hours, allowParticipation = false) {
      const route = byId.get(binding);
      if (!route || !ALLOWED_SHARE_HOURS.has(hours)) return;
      const active = invites.active(route.recipient);
      const items = sessionKeys.map(sessionKey => {
        const session = source.deck.getSession(sessionKey);
        if (!session) {
          return { sessionKey, shareable: false as const, reason: 'Session not found on this Connector' };
        }
        const existingAlias = aliases.aliasFor(route.recipient.binding, sessionKey);
        const existingShares = existingAlias ? active.filter(s => s.alias === existingAlias) : [];
        const hasAccepted = existingShares.some(s => s.state === 'accepted');
        const collabAvail = !!(execution && (workers.has(sessionKey) || !!nativeWorkerFor(sessionKey)));
        return {
          sessionKey,
          shareable: true as const,
          title: session.title || sessionKey,
          runtime: session.agentId || sessionKey.split(':')[0] || 'unknown',
          ...(existingAlias !== undefined ? { alias: existingAlias } : {}),
          existingAccepted: hasAccepted,
          existingPending: existingShares.some(s => s.state === 'pending'),
          collaborationAvailable: collabAvail,
          scope: allowParticipation && collabAvail ? 'collaborate' as const : 'read_only' as const,
        };
      });
      return {
        binding,
        hub: route.recipient.actor.issuer,
        subject: route.recipient.actor.subject,
        hours,
        includesHistory: true,
        excludes: ['attachments', 'tools', 'approvals'] as const,
        items,
      };
    },
    offerSession(binding, sessionKey, hours, options = {}) {
      const route = byId.get(binding);
      if (!route || !ALLOWED_SHARE_HOURS.has(hours)) return;
      if (!source.deck.getSession(sessionKey)) return;
      const alias = aliases.publishDynamic(route.recipient.binding, sessionKey, options.alias);
      syncRouteAliases(route);
      const deadline = shareDeadline(hours);
      let reshare: Partial<ResharePolicy> | undefined;
      if (options.reshare?.allowReshare && relayDeps?.localHubId) {
        const hops = Math.max(1, Math.min(MAX_FEDERATION_HOPS, Math.trunc(options.reshare.maxHops ?? 1)));
        reshare = {
          allowReshare: true,
          maxHops: hops,
          originHubId: relayDeps.localHubId,
          originNodeId: source.nodeId,
          hopChain: [relayDeps.localHubId],
          maxScope: options.allowParticipation && execution ? 'collaborate' : 'read_only',
          upstreamExpires: deadline,
        };
      }
      const id = invites.offer(route.recipient, alias, deadline, reshare);
      if (options.allowParticipation && execution) {
        db.prepare('INSERT OR IGNORE INTO federation_auto_participate VALUES (?)').run(id);
      }
      return { id, alias };
    },
    offerMountReshare(ownerActor, binding, mountId, hours, options = {}) {
      const route = byId.get(binding);
      if (!route || !ALLOWED_SHARE_HOURS.has(hours) || !relayDeps) return undefined;
      const localSources = relayDeps.mounts.sources(ownerActor, mountId);
      const upstream = relayDeps.mounts.provenance(mountId);
      if (!localSources.length || !upstream) return undefined;
      let downstream: ResharePolicy;
      try {
        downstream = attenuateDownstreamPolicy(
          upstream,
          relayDeps.localHubId,
          route.recipient.actor.issuer,
          {
            expires: shareDeadline(hours),
            scope: options.allowParticipation ? 'collaborate' : 'read_only',
            allowReshare: options.allowReshare,
            maxHops: options.maxHops,
          },
        );
      } catch {
        return undefined;
      }
      const preferredAlias = options.alias?.trim() || `reshare-${mountId.slice(0, 8)}`;
      const alias = segment(preferredAlias);
      aliases.publishMount(route.recipient.binding, alias, mountId);
      syncRouteAliases(route);
      const id = invites.offer(route.recipient, alias, downstream.upstreamExpires, downstream);
      audit.record({
        event: 'remote_command',
        bindingId: route.recipient.binding.bindingId,
        hubId: route.recipient.actor.issuer,
        ...(route.label ? { hubLabel: route.label } : {}),
        actorSubject: route.recipient.actor.subject,
        grantId: id,
        action: `reshare:${alias}`,
        textChars: 0,
        mediaCount: 0,
        status: 201,
        hopChain: downstream.hopChain,
      });
      return { id, alias, hopChain: downstream.hopChain, maxHops: downstream.maxHops, expires: downstream.upstreamExpires };
    },
    offer(binding, alias, hours) {
      const route = byId.get(binding);
      if (!route || !ALLOWED_SHARE_HOURS.has(hours)) return;
      const key = aliases.resolve(route.recipient.binding, alias);
      if (!key || !source.deck.getSession(key)) return;
      return invites.offer(route.recipient, alias, shareDeadline(hours));
    },
    revoke(binding, id) {
      const route = byId.get(binding);
      if (!route || !invites.deadline(id, route.recipient)) return false;
      owner.revoke(route.recipient.binding, id);
      return invites.retire(id);
    },
    addRecipientPairing(input) {
      if (source.standalone) throw new Error('Standalone Connector does not support dynamic pairing');
      if (byId.has(input.bindingId)) throw new Error('Binding ID already exists');
      const candidateKey = bindingKey({ nodeId: source.nodeId, hubId: input.hubId, bindingId: input.bindingId });
      if (db.prepare('SELECT 1 FROM federation_bindings WHERE id=? AND retired=1').get(candidateKey)) {
        throw new Error('Binding ID was previously retired; choose a new pairing ID');
      }
      const saved = pairingStore.addRecipient(input);
      const { recipient: peer, certificate } = recipientFromDynamic(saved, source.nodeId);
      if (!owner.bind(peer.binding)) {
        pairingStore.removeRecipient(saved.bindingId);
        throw new Error('Binding ID was previously retired; choose a new pairing ID');
      }
      try {
        registry.add({ recipient: peer, certificate });
      } catch (error) {
        pairingStore.removeRecipient(saved.bindingId);
        db.prepare('DELETE FROM federation_bindings WHERE id=?').run(bindingKey(peer.binding));
        throw error;
      }
      const entry: RouteEntry = {
        recipient: peer,
        certificate,
        aliases: aliases.list(peer.binding).map(item => item.alias),
        dynamic: true,
        allowFullProxy: saved.allowFullProxy,
        ...(saved.label ? { label: saved.label } : {}),
      };
      routes.push(entry);
      byId.set(saved.bindingId, entry);
      return {
        binding: saved.bindingId,
        hub: saved.hubId,
        subject: saved.subject,
        allowFullProxy: saved.allowFullProxy,
        ...(saved.label ? { label: saved.label } : {}),
      };
    },
    setRecipientFullProxy(binding, allowFullProxy) {
      const route = byId.get(binding);
      if (!route || !route.dynamic) return false;
      if (!pairingStore.setRecipientFullProxy(binding, allowFullProxy)) return false;
      route.allowFullProxy = allowFullProxy;
      return true;
    },
    setRecipientCreationPolicy(binding, policy) {
      const route = byId.get(binding);
      if (!route || !route.dynamic) return false;
      const clean = policy ? normalizeFederationCreationPolicy(policy) : null;
      if (policy && !clean) return false;
      if (!pairingStore.setRecipientCreationPolicy(binding, clean ?? null)) return false;
      if (clean) route.creationPolicy = clean;
      else delete route.creationPolicy;
      return true;
    },
    removeRecipientPairing(binding) {
      const route = byId.get(binding);
      if (!route || !route.dynamic) return false;
      db.exec('BEGIN IMMEDIATE');
      try {
        creation?.disconnect(route.recipient);
        for (const row of invites.active(route.recipient)) {
          owner.revoke(route.recipient.binding, row.id);
          invites.retire(row.id);
        }
        owner.retire(route.recipient.binding);
        pairingStore.removeRecipient(binding);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      byId.delete(binding);
      registry.removeByBinding(binding);
      const idx = routes.findIndex(item => item.recipient.binding.bindingId === binding);
      if (idx !== -1) routes.splice(idx, 1);
      return true;
    },
    pairingBundle() {
      return {
        nodeId: source.nodeId,
        origin: publicOrigin,
        ...(relayOrigin ? { relayOrigin } : {}),
        certificatePem: serverCertPem,
      };
    },
    audit(options) {
      return audit.recent(options);
    },
  };

  const { handle: handlePeer } = createPublicationHandler(
    registry,
    owner,
    invites,
    approved,
    deckReader(source.deck, aliases, source.ready, source.hydrate, source.remoteDeck),
    peer => {
      const grants = new Map<string, string>();
      const pending = new Map<string, string>();
      for (const row of invites.active(peer)) {
        if (!approved(row.id)) continue;
        if (row.state === 'accepted' && owner.resolve(peer.binding, peer.actor, row.id))
          grants.set(row.alias, row.id);
        else if (row.state === 'pending')
          pending.set(row.alias, row.id);
      }
      return layouts.list(peer).map(({ id, revision, name, content }) => {
        const pendingInvitations: string[] = [];
        const shaped = shape(content, alias => {
          const accepted = grants.get(alias);
          if (accepted) return accepted;
          const pendingId = pending.get(alias);
          if (pendingId) pendingInvitations.push(pendingId);
          return null;
        });
        return {
          id,
          revision,
          ...(name ? { name } : {}),
          ...(pendingInvitations.length ? { pendingInvitations } : {}),
          content: shaped,
        };
      });
    },
    execution?.submissions,
    creation,
    (peer, id) => {
      const state = management.participation?.(peer.binding.bindingId, id);
      if (!state || state === 'conflict' || !state.available || state.enabled) return false;
      db.prepare('INSERT OR IGNORE INTO federation_requests VALUES (?)').run(id);
      return true;
    },
    connected,
    {
      sessionMeta,
      onAccepted(peer, grantId) {
        if (!execution || !autoParticipate.get(grantId)) return;
        const target = owner.resolve(peer.binding, peer.actor, grantId);
        if (!target) return;
        const st = execution.policy.status(target);
        if (st.available && !st.enabled) {
          execution.policy.set(target, st.version, true);
        }
        db.prepare('DELETE FROM federation_auto_participate WHERE grant_id=?').run(grantId);
      },
      richHandlers: (() => {
        const resolveTargetKey = (peer: Recipient, target: ReadTarget): string | undefined => {
          if (target.resource.alias === 'created-' + target.grantId) {
            return creation?.access(peer, target.grantId)?.native;
          }
          return aliases.resolve(peer.binding, target.resource.alias);
        };
        const isRunning = (session: Record<string, unknown> | undefined): boolean => {
          if (!session) return false;
          const runtime = session.runtime as { phase?: string } | undefined;
          return session.status === 'running' || session.hasActiveRun === true
            || ['running', 'starting', 'waiting'].includes(runtime?.phase ?? '');
        };
        const readParticipationState = (target: ReadTarget) => {
          if (!execution) return null;
          const version = execution.submissions.permission(target);
          if (!version || version < 1) return null;
          const budget = execution.submissions.budget(target);
          return { grant: target.grantId, version, ...(budget ? { budget } : {}) };
        };
        const MAX_SNAPSHOT_CACHE = 24;
        type CachedSnapshotBase = {
          revision: number;
          sessionSig: string;
          baseEtagParts: unknown[];
          session: NonNullable<ReturnType<DeckStore['getSession']>>;
          messages: ReturnType<typeof attachFederationOrigins>;
          entrySigs: Array<{ id: string; sig: string }>;
          running: boolean;
          activeRunId?: string;
          capabilities: { attachments: boolean; compact: boolean; interrupt: boolean };
        };
        const snapshotCache = new Map<string, CachedSnapshotBase>();
        const computeSessionSig = (rawSession: Record<string, unknown>, running: boolean, activeRunId: string | undefined, rtPhase: string | undefined) => JSON.stringify([
          rawSession.title ?? '',
          rawSession.status ?? '',
          rawSession.model ?? '',
          rawSession.modelOverride ?? '',
          rawSession.thinkingOverride ?? '',
          rawSession.totalTokens ?? 0,
          rawSession.updatedAt ?? 0,
          running,
          activeRunId ?? '',
          rtPhase ?? '',
        ]);
        const projectWithParticipation = (base: CachedSnapshotBase, participation: ReturnType<typeof readParticipationState>) => {
          const etag = createHash('sha256').update(JSON.stringify([
            ...base.baseEtagParts,
            participation?.version ?? 0,
            participation?.budget?.remaining ?? null,
            participation?.budget?.turnsPerDay ?? null,
          ])).digest('hex').slice(0, 24);
          return {
            revision: base.revision,
            etag,
            sessionSig: base.sessionSig,
            session: base.session,
            messages: base.messages,
            entrySigs: base.entrySigs,
            running: base.running,
            ...(base.activeRunId ? { activeRunId: base.activeRunId } : {}),
            capabilities: base.capabilities,
            participation,
          };
        };
        const buildSnapshotState = async (
          target: ReadTarget,
          key: string,
          signal: AbortSignal,
          known?: { revision: number; sessionSig: string; participationKey: string; state: ReturnType<typeof projectWithParticipation> },
        ) => {
          const cachedBase = snapshotCache.get(key);
          const knownRevision = known?.revision ?? cachedBase?.revision;
          const snap = source.remoteDeck
            ? await source.remoteDeck.snapshot(key, signal, knownRevision)
            : await (async () => {
                if (!source.ready(key) && source.hydrate) {
                  try { await source.hydrate(key, signal); } catch { /* ignore */ }
                }
                const session = source.deck.getSession(key);
                const ready = source.ready(key);
                const revision = source.deck.changes.revision;
                if (ready && session && knownRevision !== undefined && revision === knownRevision) {
                  return { ready, unchangedRevision: true as const, session, messages: [], revision };
                }
                return {
                  ready,
                  session,
                  messages: session ? source.deck.getMessages(key) : [],
                  revision,
                };
              })();
          if (!snap.ready || !snap.session) {
            snapshotCache.delete(key);
            return undefined;
          }
          const rawSession = snap.session as unknown as Record<string, unknown>;
          const rtObj = rawSession.runtime as { turnId?: string; phase?: string } | undefined;
          const activeRunId = typeof rtObj?.turnId === 'string' && rtObj.turnId
            ? rtObj.turnId
            : typeof rawSession.activeRunId === 'string' && rawSession.activeRunId
              ? rawSession.activeRunId
              : undefined;
          const running = isRunning(rawSession);
          const sessionSig = computeSessionSig(rawSession, running, activeRunId, rtObj?.phase);
          const participation = readParticipationState(target);
          const participationKey = `${participation?.version ?? 0}:${participation?.budget?.remaining ?? ''}:${participation?.budget?.turnsPerDay ?? ''}`;

          // Fast path: deck revision, session metadata, and participation all match —
          // zero history slicing, zero SQLite audit lookup, zero SHA-256 rehashing.
          if (snap.unchangedRevision && known && known.revision === snap.revision
            && known.sessionSig === sessionSig && known.participationKey === participationKey) {
            return known.state;
          }
          if (snap.unchangedRevision && cachedBase && cachedBase.revision === snap.revision && cachedBase.sessionSig === sessionSig) {
            snapshotCache.delete(key);
            snapshotCache.set(key, cachedBase);
            return projectWithParticipation(cachedBase, participation);
          }

          let fullMessages = snap.messages;
          if (snap.unchangedRevision) {
            const refreshed = source.remoteDeck
              ? await source.remoteDeck.snapshot(key, signal)
              : { ready: true, session: snap.session, messages: source.deck.getMessages(key), revision: source.deck.changes.revision };
            if (!refreshed.ready || !refreshed.session) {
              snapshotCache.delete(key);
              return undefined;
            }
            fullMessages = refreshed.messages;
          }

          const runtimeId = key.split(':')[0] || '';
          const capabilities = {
            attachments: runtimeId !== 'hermes',
            compact: runtimeId === 'claude-code' || runtimeId === 'ghcp' || runtimeId === 'antigravity',
            interrupt: true,
          };
          const tail = fullMessages.slice(-160);
          const origins = audit.originsForSession(key);
          const enriched = attachFederationOrigins(tail, origins);
          const entrySigs = enriched.map(item => {
            const m = item as unknown as Record<string, unknown>;
            const text = typeof m.text === 'string' ? m.text : '';
            const orig = m.federationOrigin ? JSON.stringify(m.federationOrigin) : '';
            return {
              id: typeof m.id === 'string' ? m.id : '',
              sig: JSON.stringify([
                m.id ?? '',
                text.length,
                text.slice(-32),
                m.updatedAt ?? 0,
                m.status ?? '',
                Array.isArray(m.media) ? m.media.length : 0,
                m.toolPhase ?? '',
                m.toolDetailAvailable ? 1 : 0,
                orig,
              ]),
            };
          });
          const last = enriched[enriched.length - 1] as unknown as Record<string, unknown> | undefined;
          const prev = enriched[enriched.length - 2] as unknown as Record<string, unknown> | undefined;
          const base: CachedSnapshotBase = {
            revision: snap.revision,
            sessionSig,
            baseEtagParts: [
              sessionSig,
              enriched.length,
              origins.length,
              prev ? entrySigs[enriched.length - 2]?.sig : null,
              last ? entrySigs[enriched.length - 1]?.sig : null,
            ],
            session: snap.session,
            messages: enriched,
            entrySigs,
            running,
            ...(activeRunId ? { activeRunId } : {}),
            capabilities,
          };
          snapshotCache.delete(key);
          snapshotCache.set(key, base);
          while (snapshotCache.size > MAX_SNAPSHOT_CACHE) {
            const oldest = snapshotCache.keys().next().value;
            if (oldest === undefined) break;
            snapshotCache.delete(oldest);
          }
          return projectWithParticipation(base, participation);
        };
        const resolveMountRelay = (peer: Recipient, target: ReadTarget) => {
          const sourceEntry = aliases.sourceOf(peer.binding, target.resource.alias);
          if (sourceEntry?.kind !== 'mount') return undefined;
          const upstreamPolicy = relayDeps?.mounts.provenance(sourceEntry.mountId);
          const upstreamSource = relayDeps?.mounts.sourcesByMountId(sourceEntry.mountId)[0];
          const upstreamPeer = upstreamSource && relayDeps?.peers.find(
            p => bindingKey(p.recipient.binding) === bindingKey(upstreamSource.binding),
          );
          return {
            mountId: sourceEntry.mountId,
            relayHubId: relayDeps?.localHubId ?? target.binding.hubId,
            upstreamPolicy,
            upstreamSource,
            upstreamPeer,
            onRevoked: () => {
              owner.revoke(peer.binding, target.grantId);
              invites.retire(target.grantId);
            },
          };
        };
        return {
          async snapshot(peer, target, signal, since) {
            const mountRelay = resolveMountRelay(peer, target);
            if (mountRelay) {
              if (!mountRelay.upstreamPolicy || !mountRelay.upstreamSource || !mountRelay.upstreamPeer) return undefined;
              const upstreamPeer = mountRelay.upstreamPeer;
              const relayRes = await relayUpstreamSessionRequest({
                upstreamPolicy: mountRelay.upstreamPolicy,
                relayHubId: mountRelay.relayHubId,
                downstreamHubId: peer.actor.issuer,
                upstreamGrantId: mountRelay.upstreamSource.grantId,
                action: 'snapshot',
                ...(since ? { subPath: `?since=${since}` } : {}),
                signal,
                dispatchUpstream: (path, sig) => upstreamPeer.dispatch(upstreamPeer.recipient, path, sig),
                onRevoked: mountRelay.onRevoked,
              });
              if (!relayRes.ok) return undefined;
              const data = await relayRes.json().catch(() => null) as Record<string, unknown> | null;
              if (!data || typeof data.revision !== 'number') return undefined;
              return {
                revision: data.revision,
                ...(typeof data.etag === 'string' ? { etag: data.etag } : {}),
                ...(data.unchanged === true ? { unchanged: true } : {}),
                ...(data.session !== undefined ? { session: data.session } : {}),
                ...(Array.isArray(data.messages) ? { messages: data.messages } : {}),
                running: data.running === true,
                ...(typeof data.activeRunId === 'string' ? { activeRunId: data.activeRunId } : {}),
                capabilities: data.capabilities && typeof data.capabilities === 'object'
                  ? data.capabilities as { attachments: boolean; compact: boolean; interrupt: boolean }
                  : { attachments: false, compact: false, interrupt: false },
                participation: null,
              };
            }
            const key = resolveTargetKey(peer, target);
            if (!key) return undefined;
            const state = await buildSnapshotState(target, key, signal);
            if (!state) return undefined;
            if (since && since === state.etag) {
              return {
                revision: state.revision,
                etag: state.etag,
                unchanged: true,
                running: state.running,
                ...(state.activeRunId ? { activeRunId: state.activeRunId } : {}),
                capabilities: state.capabilities,
                participation: state.participation,
              };
            }
            return {
              revision: state.revision,
              etag: state.etag,
              session: state.session,
              messages: state.messages,
              running: state.running,
              ...(state.activeRunId ? { activeRunId: state.activeRunId } : {}),
              capabilities: state.capabilities,
              participation: state.participation,
            };
          },
          stream(peer, target, signal, since, allowed) {
            const mountRelay = resolveMountRelay(peer, target);
            if (mountRelay) {
              if (!mountRelay.upstreamPolicy || !mountRelay.upstreamSource || !mountRelay.upstreamPeer) return undefined;
              const upstreamPeer = mountRelay.upstreamPeer;
              return relayUpstreamSessionRequest({
                upstreamPolicy: mountRelay.upstreamPolicy,
                relayHubId: mountRelay.relayHubId,
                downstreamHubId: peer.actor.issuer,
                upstreamGrantId: mountRelay.upstreamSource.grantId,
                action: 'stream',
                ...(since ? { subPath: `?since=${since}` } : {}),
                signal,
                dispatchUpstream: (path, sig) => upstreamPeer.dispatch(upstreamPeer.recipient, path, sig),
                onRevoked: mountRelay.onRevoked,
              });
            }
            const key = resolveTargetKey(peer, target);
            if (!key) return undefined;
            const encoder = new TextEncoder();
            const KEEPALIVE_MS = 15_000;
            const COALESCE_MS = 150;
            const MAX_LIFETIME_MS = Math.round(5 * 60_000 * (0.85 + Math.random() * 0.3));
            const MAX_DELTA_ITEMS = 20;
            let closed = false;
            const loopAbort = new AbortController();
            const onAbort = () => loopAbort.abort();
            signal.addEventListener('abort', onAbort, { once: true });
            const streamSignal = loopAbort.signal;

            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                const send = (chunk: string) => {
                  if (closed || streamSignal.aborted) return false;
                  try {
                    controller.enqueue(encoder.encode(chunk));
                    return true;
                  } catch {
                    closed = true;
                    loopAbort.abort();
                    return false;
                  }
                };
                const finish = () => {
                  if (closed) return;
                  closed = true;
                  signal.removeEventListener('abort', onAbort);
                  try { controller.close(); } catch { /* already closed */ }
                };
                const sleep = (ms: number) => new Promise<void>(resolve => {
                  if (streamSignal.aborted || ms <= 0) { resolve(); return; }
                  const t = setTimeout(() => {
                    streamSignal.removeEventListener('abort', done);
                    resolve();
                  }, ms);
                  const done = () => { clearTimeout(t); resolve(); };
                  streamSignal.addEventListener('abort', done, { once: true });
                });

                void (async () => {
                  const deadline = Date.now() + MAX_LIFETIME_MS;
                  let lastEtag: string | undefined;
                  let lastEntries: Array<{ id: string; sig: string }> | undefined;
                  let lastRevision = 0;
                  let lastKnown: { revision: number; sessionSig: string; participationKey: string; state: NonNullable<Awaited<ReturnType<typeof buildSnapshotState>>> } | undefined;
                  let lastPingAt = Date.now();
                  let lastCheckAt = 0;

                  try {
                    while (!closed && !streamSignal.aborted && Date.now() < deadline) {
                      if (!allowed()) {
                        send('event: revoked\ndata: {}\n\n');
                        break;
                      }
                      const state = await buildSnapshotState(target, key, streamSignal, lastKnown);
                      lastCheckAt = Date.now();
                      if (!allowed() || !state) {
                        send('event: revoked\ndata: {}\n\n');
                        break;
                      }
                      lastRevision = state.revision;
                      const pKey = `${state.participation?.version ?? 0}:${state.participation?.budget?.remaining ?? ''}:${state.participation?.budget?.turnsPerDay ?? ''}`;
                      lastKnown = { revision: state.revision, sessionSig: state.sessionSig, participationKey: pKey, state };

                      if (!lastEntries) {
                        if (since && since === state.etag) {
                          lastEtag = state.etag;
                          lastEntries = state.entrySigs;
                          const payload = {
                            revision: state.revision,
                            etag: state.etag,
                            running: state.running,
                            ...(state.activeRunId ? { activeRunId: state.activeRunId } : {}),
                            capabilities: state.capabilities,
                            participation: state.participation,
                          };
                          if (!send(`event: status\ndata: ${JSON.stringify(payload)}\n\n`)) break;
                          lastPingAt = Date.now();
                        } else {
                          send(`event: reset\ndata: ${JSON.stringify({ etag: state.etag })}\n\n`);
                          break;
                        }
                      } else if (state.etag !== lastEtag) {
                        let firstDiff = 0;
                        const minLen = Math.min(lastEntries.length, state.entrySigs.length);
                        while (firstDiff < minLen
                          && lastEntries[firstDiff]?.id === state.entrySigs[firstDiff]?.id
                          && lastEntries[firstDiff]?.sig === state.entrySigs[firstDiff]?.sig) {
                          firstDiff++;
                        }
                        const changedCount = state.entrySigs.length - firstDiff;
                        if (state.entrySigs.length >= lastEntries.length - 1 && changedCount >= 0 && changedCount <= MAX_DELTA_ITEMS) {
                          const payload = {
                            revision: state.revision,
                            baseEtag: lastEtag,
                            etag: state.etag,
                            unchangedCount: firstDiff,
                            upsert: changedCount > 0 ? state.messages.slice(firstDiff) : [],
                            total: state.messages.length,
                            session: state.session,
                            running: state.running,
                            ...(state.activeRunId ? { activeRunId: state.activeRunId } : {}),
                            capabilities: state.capabilities,
                            participation: state.participation,
                          };
                          lastEtag = state.etag;
                          lastEntries = state.entrySigs;
                          if (!send(`event: delta\ndata: ${JSON.stringify(payload)}\n\n`)) break;
                          lastPingAt = Date.now();
                        } else {
                          send(`event: reset\ndata: ${JSON.stringify({ etag: state.etag })}\n\n`);
                          break;
                        }
                      } else if (Date.now() - lastPingAt >= KEEPALIVE_MS) {
                        if (!send(': ping\n\n')) break;
                        lastPingAt = Date.now();
                      }

                      const remainingLife = deadline - Date.now();
                      if (remainingLife <= 0) break;
                      const waitMs = Math.min(KEEPALIVE_MS, remainingLife);
                      if (source.remoteDeck) {
                        await source.remoteDeck.waitChange(lastRevision, streamSignal, waitMs);
                      } else {
                        await source.deck.changes.wait(lastRevision, streamSignal, waitMs);
                      }
                      const elapsedSinceCheck = Date.now() - lastCheckAt;
                      if (elapsedSinceCheck < COALESCE_MS && !streamSignal.aborted) {
                        await sleep(COALESCE_MS - elapsedSinceCheck);
                      }
                    }
                  } catch {
                    /* Stream aborted or source temporarily unavailable; client reconnects. */
                  } finally {
                    finish();
                  }
                })();
              },
              cancel() {
                closed = true;
                signal.removeEventListener('abort', onAbort);
                loopAbort.abort();
              },
            });
            return new Response(body, {
              status: 200,
              headers: {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'private, no-store, no-transform',
                'x-accel-buffering': 'no',
              },
            });
          },
          async media(peer, target, messageId, resourceId, signal) {
            const mountRelay = resolveMountRelay(peer, target);
            if (mountRelay) {
              if (!mountRelay.upstreamPolicy || !mountRelay.upstreamSource || !mountRelay.upstreamPeer) return undefined;
              const upstreamPeer = mountRelay.upstreamPeer;
              const relayRes = await relayUpstreamSessionRequest({
                upstreamPolicy: mountRelay.upstreamPolicy,
                relayHubId: mountRelay.relayHubId,
                downstreamHubId: peer.actor.issuer,
                upstreamGrantId: mountRelay.upstreamSource.grantId,
                action: 'media',
                subPath: `/${encodeURIComponent(messageId)}/${encodeURIComponent(resourceId)}`,
                signal,
                dispatchUpstream: (path, sig) => upstreamPeer.dispatch(upstreamPeer.recipient, path, sig),
                onRevoked: mountRelay.onRevoked,
              });
              if (!relayRes.ok) return undefined;
              return {
                contentType: relayRes.headers.get('content-type') || 'application/octet-stream',
                bytes: new Uint8Array(await relayRes.arrayBuffer()),
              };
            }
            const key = resolveTargetKey(peer, target);
            if (!key || !source.nativeBridge?.fetchMedia) return undefined;
            return source.nativeBridge.fetchMedia(key, messageId, resourceId, signal);
          },
          async detail(peer, target, messageId, signal) {
            const mountRelay = resolveMountRelay(peer, target);
            if (mountRelay) {
              if (!mountRelay.upstreamPolicy || !mountRelay.upstreamSource || !mountRelay.upstreamPeer) return undefined;
              const upstreamPeer = mountRelay.upstreamPeer;
              const relayRes = await relayUpstreamSessionRequest({
                upstreamPolicy: mountRelay.upstreamPolicy,
                relayHubId: mountRelay.relayHubId,
                downstreamHubId: peer.actor.issuer,
                upstreamGrantId: mountRelay.upstreamSource.grantId,
                action: 'detail',
                subPath: `/${encodeURIComponent(messageId)}`,
                signal,
                dispatchUpstream: (path, sig) => upstreamPeer.dispatch(upstreamPeer.recipient, path, sig),
                onRevoked: mountRelay.onRevoked,
              });
              if (!relayRes.ok) return undefined;
              const parsed = await relayRes.json().catch(() => null) as { message?: unknown; updatedAt?: unknown } | null;
              if (!parsed || parsed.message === undefined) return undefined;
              return { message: parsed.message, updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now() };
            }
            const key = resolveTargetKey(peer, target);
            if (!key || !source.nativeBridge?.fetchToolDetail) return undefined;
            return source.nativeBridge.fetchToolDetail(key, messageId, signal);
          },
          async command(peer, target, input) {
            const key = resolveTargetKey(peer, target);
            const route = byId.get(peer.binding.bindingId);
            const baseAudit = {
              id: input.commandId,
              event: 'remote_command' as const,
              bindingId: peer.binding.bindingId,
              hubId: peer.actor.issuer,
              ...(route?.label ? { hubLabel: route.label } : {}),
              actorSubject: peer.actor.subject,
              ...(input.senderLabel ? { senderLabel: input.senderLabel } : {}),
              grantId: target.grantId,
              ...(key ? { sessionKey: key } : {}),
              action: input.action,
              textChars: typeof input.text === 'string' ? input.text.length : 0,
              mediaCount: Array.isArray(input.media) ? input.media.length : 0,
              ...(typeof input.text === 'string' && input.text ? { textPreview: input.text.slice(0, 120) } : {}),
            };
            if (!key || !hasNativeCollab || workers.has(key) || !source.nativeBridge?.sendRichCommand) {
              audit.record({ ...baseAudit, status: 403 });
              throw new TurnAuthorizationError();
            }
            try {
              const result = await source.nativeBridge.sendRichCommand(key, input);
              audit.record({ ...baseAudit, status: 202 });
              return result;
            } catch (error) {
              audit.record({ ...baseAudit, status: error instanceof TurnAuthorizationError ? 403 : 500 });
              throw error;
            }
          },
          onSubmitAudit(peer, target, input) {
            const key = resolveTargetKey(peer, target);
            const route = byId.get(peer.binding.bindingId);
            audit.record({
              id: input.commandId,
              event: 'remote_submit',
              bindingId: peer.binding.bindingId,
              hubId: peer.actor.issuer,
              ...(route?.label ? { hubLabel: route.label } : {}),
              actorSubject: peer.actor.subject,
              ...(input.senderLabel ? { senderLabel: input.senderLabel } : {}),
              grantId: target.grantId,
              ...(key ? { sessionKey: key } : {}),
              action: 'send',
              textChars: input.text.length,
              mediaCount: 0,
              ...(input.text ? { textPreview: input.text.slice(0, 120) } : {}),
              status: input.status,
            });
          },
          async models(peer, target, signal) {
            const key = resolveTargetKey(peer, target);
            if (!key || workers.has(key) || !source.hubProxy) return undefined;
            const session = source.deck.getSession(key) as unknown as Record<string, unknown> | undefined;
            if (!session) return undefined;
            const src = typeof session.source === 'string' ? session.source : (key.split(':')[0] || '');
            if (src === 'hermes') {
              return {
                supported: false,
                runtime: 'hermes',
                supportsThinking: false,
                models: [],
                currentModel: typeof session.model === 'string' ? session.model : null,
                modelOverride: null,
                currentThinking: null,
              };
            }
            const sdk = src === 'claude-code' || src === 'ghcp' || src === 'antigravity';
            const runtime = sdk ? src : src === 'codex' ? 'codex' : 'openclaw';
            const decoded = decodeHubSessionId(key);
            const envConn = typeof session.envConnectionId === 'string' && session.envConnectionId ? session.envConnectionId : undefined;
            const connectionId = envConn ?? (decoded ? decoded.connectionId : source.connectionId);
            const res = await source.hubProxy({
              method: 'GET',
              path: `/api/hub/v1/connections/${encodeURIComponent(connectionId)}/models/${encodeURIComponent(runtime)}`,
              signal,
            });
            let models: Array<{ id: string; label: string }> = [];
            if (res.status === 200) {
              try {
                const parsed = JSON.parse(Buffer.from(res.body).toString('utf8')) as { models?: unknown };
                if (Array.isArray(parsed.models)) {
                  models = parsed.models.filter(
                    (m): m is { id: string; label: string } =>
                      !!m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string' && typeof (m as { label?: unknown }).label === 'string',
                  );
                }
              } catch { /* Return empty catalog on malformed JSON. */ }
            }
            return {
              supported: res.status === 200 || models.length > 0,
              runtime,
              supportsThinking: runtime === 'codex' || runtime === 'openclaw',
              models,
              currentModel: typeof session.modelOverride === 'string' && session.modelOverride
                ? session.modelOverride
                : typeof session.model === 'string' && session.model
                  ? session.model
                  : null,
              modelOverride: typeof session.modelOverride === 'string' && session.modelOverride ? session.modelOverride : null,
              currentThinking: typeof session.thinkingOverride === 'string' && session.thinkingOverride ? session.thinkingOverride : null,
            };
          },
          async settings(peer, target, input) {
            const key = resolveTargetKey(peer, target);
            if (!key || !hasNativeCollab || workers.has(key) || !source.hubProxy) {
              return { status: 404, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Unavailable"}')) };
            }
            const raw = input.payload;
            let sanitized: Record<string, unknown> | undefined;
            if (typeof raw.title === 'string' && Object.keys(raw).length === 1) {
              const title = raw.title.trim().slice(0, 200);
              if (title) sanitized = { title };
            } else if (Object.hasOwn(raw, 'model') && (raw.model === null || (typeof raw.model === 'string' && raw.model.length <= 200))) {
              const next: Record<string, unknown> = { model: raw.model };
              if (Object.hasOwn(raw, 'thinking')) {
                if (raw.thinking !== null && (typeof raw.thinking !== 'string' || raw.thinking.length > 64)) {
                  return { status: 400, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Invalid thinking override"}')) };
                }
                next.thinking = raw.thinking;
              }
              sanitized = next;
            } else if (Object.hasOwn(raw, 'goal') && Object.keys(raw).length === 1) {
              sanitized = { goal: raw.goal };
            }
            if (!sanitized) {
              return { status: 400, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Invalid settings payload"}')) };
            }
            const decoded = decodeHubSessionId(key);
            const hubSessionId = decoded ? key : encodeHubSessionId(source.connectionId, key);
            const bodyJson = JSON.stringify({ ...sanitized, idempotencyKey: input.commandId });
            const res = await source.hubProxy({
              method: 'PATCH',
              path: `/api/sessions/${encodeURIComponent(hubSessionId)}`,
              contentType: 'application/json',
              body: new Uint8Array(Buffer.from(bodyJson, 'utf8')),
              signal: input.signal,
            });
            const route = byId.get(peer.binding.bindingId);
            audit.record({
              id: input.commandId,
              event: 'remote_command',
              bindingId: peer.binding.bindingId,
              hubId: peer.actor.issuer,
              ...(route?.label ? { hubLabel: route.label } : {}),
              actorSubject: peer.actor.subject,
              ...(input.senderLabel ? { senderLabel: input.senderLabel } : {}),
              grantId: target.grantId,
              sessionKey: key,
              action: 'update_settings',
              textChars: bodyJson.length,
              mediaCount: 0,
              textPreview: JSON.stringify(sanitized).slice(0, 120),
              status: res.status,
            });
            return res;
          },
          async resource(peer, target, input) {
            const mountRelay = resolveMountRelay(peer, target);
            if (mountRelay) {
              if (input.kind === 'stream') {
                return { status: 403, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Use stream endpoint"}')) };
              }
              if (!mountRelay.upstreamPolicy || !mountRelay.upstreamSource || !mountRelay.upstreamPeer) {
                return { status: 403, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Reshare unavailable"}')) };
              }
              const upstreamPeer = mountRelay.upstreamPeer;
              const relayRes = await relayUpstreamSessionRequest({
                upstreamPolicy: mountRelay.upstreamPolicy,
                relayHubId: mountRelay.relayHubId,
                downstreamHubId: peer.actor.issuer,
                upstreamGrantId: mountRelay.upstreamSource.grantId,
                action: input.kind,
                ...(input.query ? { subPath: input.query } : {}),
                signal: input.signal,
                dispatchUpstream: (path, sig) => upstreamPeer.dispatch(upstreamPeer.recipient, path, sig),
                onRevoked: mountRelay.onRevoked,
              });
              return {
                status: relayRes.status,
                contentType: relayRes.headers.get('content-type') || 'application/json',
                body: new Uint8Array(await relayRes.arrayBuffer()),
              };
            }
            const key = resolveTargetKey(peer, target);
            if (!key || workers.has(key) || (input.method !== 'GET' && !hasNativeCollab) || !source.hubProxy) {
              return { status: 404, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Unavailable"}')) };
            }
            const decoded = decodeHubSessionId(key);
            const hubSessionId = decoded ? key : encodeHubSessionId(source.connectionId, key);
            let targetPath: string | undefined;
            if (input.method === 'GET') {
              const allowedReads = new Set(['token-usage', 'files', 'skills', 'goal', 'guidance', 'interactions', 'automation']);
              if (allowedReads.has(input.kind)) {
                const q = input.query && /^\?[a-zA-Z0-9_=&.%-]{0,512}$/.test(input.query) ? input.query : '';
                targetPath = `/api/hub/v1/sessions/${encodeURIComponent(hubSessionId)}/${input.kind}${q}`;
              }
            } else if (input.method === 'PUT' && input.kind === 'guidance') {
              targetPath = `/api/hub/v1/sessions/${encodeURIComponent(hubSessionId)}/guidance`;
            } else if (input.method === 'POST' && input.kind === 'interactions' && input.subId) {
              targetPath = `/api/hub/v1/sessions/${encodeURIComponent(hubSessionId)}/interactions/${encodeURIComponent(input.subId)}/answer`;
            }
            if (!targetPath) {
              return { status: 403, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Forbidden"}')) };
            }
            const res = await source.hubProxy({
              method: input.method,
              path: targetPath,
              ...(input.contentType ? { contentType: input.contentType } : {}),
              ...(input.body ? { body: input.body } : {}),
              signal: input.signal,
            });
            if (input.method !== 'GET') {
              const route = byId.get(peer.binding.bindingId);
              audit.record({
                event: 'remote_command',
                bindingId: peer.binding.bindingId,
                hubId: peer.actor.issuer,
                ...(route?.label ? { hubLabel: route.label } : {}),
                actorSubject: peer.actor.subject,
                ...(input.senderLabel ? { senderLabel: input.senderLabel } : {}),
                grantId: target.grantId,
                sessionKey: key,
                action: input.kind === 'guidance' ? 'update_guidance' : 'answer_interaction',
                textChars: input.body?.byteLength ?? 0,
                mediaCount: 0,
                status: res.status,
              });
            }
            return res;
          },
        };
      })(),
      ...(source.hubProxy
        ? {
            async hubProxy(peer, input) {
              const route = byId.get(peer.binding.bindingId);
              const cleanPath = input.path.split('?')[0] ?? input.path;
              const recordProxyAudit = (status: number) => {
                audit.record({
                  event: 'hub_proxy',
                  bindingId: peer.binding.bindingId,
                  hubId: peer.actor.issuer,
                  ...(route?.label ? { hubLabel: route.label } : {}),
                  actorSubject: peer.actor.subject,
                  ...(input.senderLabel ? { senderLabel: input.senderLabel } : {}),
                  action: `${input.method} ${cleanPath}`,
                  textChars: input.body?.byteLength ?? 0,
                  mediaCount: 0,
                  status,
                });
              };
              if (!route) {
                recordProxyAudit(403);
                return { status: 403, contentType: 'application/json', body: new Uint8Array(Buffer.from('{"error":"Forbidden"}')) };
              }
              let allowedPath: string | undefined;
              if (route.allowFullProxy) {
                allowedPath = normalizeAllowedHubProxyPath(input.path);
              } else {
                const now = Date.now();
                const allowedKeys = new Set<string>();
                for (const row of invites.active(peer)) {
                  if (row.state !== 'accepted') continue;
                  const until = approved(row.id) ?? 0;
                  if (until <= now || row.expires <= now) continue;
                  const resolvedKey = row.alias === 'created-' + row.id
                    ? creation?.access(peer, row.id)?.native
                    : aliases.resolve(peer.binding, row.alias);
                  if (!resolvedKey) continue;
                  allowedKeys.add(resolvedKey);
                  const decoded = decodeHubSessionId(resolvedKey);
                  allowedKeys.add(decoded ? resolvedKey : encodeHubSessionId(source.connectionId, resolvedKey));
                }
                allowedPath = normalizeScopedHubProxyPath(input.path, input.method, allowedKeys);
              }
              if (!allowedPath) {
                recordProxyAudit(403);
                return {
                  status: 403,
                  contentType: 'application/json',
                  body: new Uint8Array(Buffer.from(route.allowFullProxy
                    ? '{"error":"Path not allowed"}'
                    : '{"error":"Full Hub proxy is not enabled for this recipient"}')),
                };
              }
              const res = await source.hubProxy!({
                method: input.method,
                path: allowedPath,
                ...(input.contentType ? { contentType: input.contentType } : {}),
                ...(input.ifNoneMatch ? { ifNoneMatch: input.ifNoneMatch } : {}),
                ...(input.historyDelta === '1' ? { historyDelta: '1' as const } : {}),
                ...(input.body ? { body: input.body } : {}),
                signal: input.signal,
              });
              recordProxyAudit(res.status);
              return res;
            },
            notebookHandlers: createNotebookPeerHandlers({
              store: notebookStore,
              hubProxy: input => source.hubProxy!({
                method: input.method,
                path: input.path,
                ...(input.contentType ? { contentType: input.contentType } : {}),
                ...(input.ifNoneMatch ? { ifNoneMatch: input.ifNoneMatch } : {}),
                ...(input.historyDelta === '1' ? { historyDelta: '1' as const } : {}),
                ...(input.notebookFormat ? { notebookFormat: input.notebookFormat } : {}),
                ...(input.body ? { body: input.body } : {}),
                signal: input.signal,
              }),
              audit,
              changeBus: notebookChangeBus,
              labelForBinding: id => byId.get(id)?.label,
            }),
          }
        : {}),
      directCreation: {
        capabilities(peer): FederationCreationCapabilities {
          const route = byId.get(peer.binding.bindingId);
          const policy = route?.creationPolicy;
          if (!route || !policy?.enabled || !creation) return { enabled: false };
          const allProfiles = creation.profileIds().map(id => {
            const nat = nativeCreationConfigs.find(c => c.id === id);
            return { id, ...(nat ? { runtime: nat.runtime } : {}) };
          });
          const allowed = allProfiles.filter(p => {
            if (policy.allowedProfiles?.length && !policy.allowedProfiles.includes(p.id)) return false;
            if (p.runtime && !policy.allowedRuntimes.includes(p.runtime)) return false;
            if (!p.runtime && policy.allowedProfiles?.length && !policy.allowedProfiles.includes(p.id)) return false;
            return true;
          });
          const usage = creation.quotaUsage(peer);
          return {
            enabled: true,
            runtimes: [...new Set(allowed.map(p => p.runtime).filter((r): r is NonNullable<typeof r> => Boolean(r)))],
            profiles: allowed,
            remainingToday: Math.max(0, policy.maxSessionsPerDay - usage.todayCount),
            maxSessionsPerDay: policy.maxSessionsPerDay,
            activeCount: usage.activeCount,
            maxActiveSessions: policy.maxActiveSessions,
            autoParticipate: policy.autoParticipate,
          };
        },
        async create(peer, input) {
          const route = byId.get(peer.binding.bindingId);
          const policy = route?.creationPolicy;
          if (!route || !policy?.enabled || !creation) {
            return Response.json({ error: 'Direct session creation is disabled' }, { status: 403 });
          }
          if ('cwd' in input || 'directory' in input || 'workspace' in input) {
            return Response.json({ error: 'Raw cwd is not allowed; select a named profileId' }, { status: 400 });
          }
          const profileId = typeof input.profileId === 'string' ? input.profileId.trim() : '';
          const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
          if (!profileId || !/^[a-f0-9-]{36}$/.test(requestId)) {
            return Response.json({ error: 'profileId and UUID requestId are required' }, { status: 400 });
          }
          const nat = nativeCreationConfigs.find(c => c.id === profileId);
          if (policy.allowedProfiles?.length && !policy.allowedProfiles.includes(profileId)) {
            return Response.json({ error: 'Creation profile is not allowed' }, { status: 403 });
          }
          if (nat && !policy.allowedRuntimes.includes(nat.runtime)) {
            return Response.json({ error: 'Runtime is not allowed for this recipient' }, { status: 403 });
          }
          const result = await creation.redeemDirect(peer, profileId, requestId, {
            maxSessionsPerDay: policy.maxSessionsPerDay,
            maxActiveSessions: policy.maxActiveSessions,
            defaultShareHours: policy.defaultShareHours,
          });
          if (!result) return Response.json({ error: 'Creation profile unavailable' }, { status: 404 });
          if (result.state === 'quota_exceeded') {
            return Response.json({ error: 'Session creation quota exceeded' }, { status: 429 });
          }
          if (result.state !== 'created') {
            return Response.json({ state: 'unknown', grant: result.id }, { status: 202 });
          }
          const access = creation.access(peer, result.id);
          if (!access) return Response.json({ error: 'Created session unavailable' }, { status: 404 });
          if (!result.reused) {
            if (!invites.attachCreated(result.id, peer, access.alias, access.expires)) {
              return Response.json({ error: 'Could not attach created session grant' }, { status: 409 });
            }
            if (policy.autoParticipate) {
              db.prepare('INSERT OR IGNORE INTO federation_auto_participate VALUES (?)').run(result.id);
              const resolved = owner.resolve(peer.binding, peer.actor, result.id);
              if (resolved) owner.apply(resolved, owner.current(resolved)?.revision ?? 0, Math.min(Date.now() + MAX_LEASE_MS, access.expires), access.expires);
            }
            audit.record({
              event: 'session_create',
              commandId: requestId,
              bindingId: peer.binding.bindingId,
              hubId: peer.actor.issuer,
              ...(route.label ? { hubLabel: route.label } : {}),
              actorSubject: peer.actor.subject,
              grantId: result.id,
              sessionKey: access.native,
              action: `direct:${profileId}`,
              textChars: 0,
              mediaCount: 0,
              status: 201,
            });
          }
          return Response.json({ state: 'created', grant: result.id, alias: access.alias, ...(result.reused ? { reused: true } : {}) });
        },
      },
    },
  );
  const notebookManagement: NotebookManagement = {
    list() {
      const results = [];
      for (const route of routes) {
        for (const row of notebookStore.listByBinding(route.recipient.binding)) {
          results.push({
            id: row.id,
            binding: route.recipient.binding.bindingId,
            hub: route.recipient.actor.issuer,
            subject: route.recipient.actor.subject,
            alias: row.alias,
            kind: row.kind,
            targetId: row.targetId,
            scope: row.scope,
            includeArchive: row.includeArchive,
            policyVersion: row.policyVersion,
            expires: row.expires,
            state: row.state,
            ...(row.title ? { title: row.title } : {}),
          });
        }
      }
      return results;
    },
    offer(ownerUserId, input) {
      const route = byId.get(input.binding);
      if (!route) return undefined;
      const until = input.hours === 0 ? PERMANENT_SHARE_UNTIL_MS : Date.now() + input.hours * 3_600_000;
      const row = notebookStore.offer(route.recipient, {
        kind: input.kind,
        targetId: input.targetId,
        ownerUserId,
        ...(input.title ? { title: input.title } : {}),
        scope: input.scope,
        includeArchive: input.includeArchive,
        until,
      });
      audit.record({
        event: 'notebook_grant',
        bindingId: route.recipient.binding.bindingId,
        hubId: route.recipient.actor.issuer,
        ...(route.label ? { hubLabel: route.label } : {}),
        actorSubject: route.recipient.actor.subject,
        grantId: row.id,
        action: `offer:${row.scope}`,
        textChars: 0,
        mediaCount: 0,
        status: 201,
      });
      return {
        id: row.id,
        binding: route.recipient.binding.bindingId,
        hub: route.recipient.actor.issuer,
        subject: route.recipient.actor.subject,
        alias: row.alias,
        kind: row.kind,
        targetId: row.targetId,
        scope: row.scope,
        includeArchive: row.includeArchive,
        policyVersion: row.policyVersion,
        expires: row.expires,
        state: row.state,
        ...(row.title ? { title: row.title } : {}),
      };
    },
    setPolicy(_owner, bindingId, grantId, expectedPolicyVersion, next) {
      const route = byId.get(bindingId);
      if (!route) return undefined;
      const updated = notebookStore.setPolicy(route.recipient.binding, grantId, expectedPolicyVersion, next);
      if (!updated || updated === 'conflict') return updated;
      notebookChangeBus.emit({ kind: 'scope', grantId: updated.id, alias: updated.alias });
      audit.record({
        event: 'notebook_grant',
        bindingId: route.recipient.binding.bindingId,
        hubId: route.recipient.actor.issuer,
        ...(route.label ? { hubLabel: route.label } : {}),
        actorSubject: route.recipient.actor.subject,
        grantId: updated.id,
        action: `policy:${updated.scope}:v${updated.policyVersion}`,
        textChars: 0,
        mediaCount: 0,
        status: 200,
      });
      return {
        id: updated.id,
        binding: route.recipient.binding.bindingId,
        hub: route.recipient.actor.issuer,
        subject: route.recipient.actor.subject,
        alias: updated.alias,
        kind: updated.kind,
        targetId: updated.targetId,
        scope: updated.scope,
        includeArchive: updated.includeArchive,
        policyVersion: updated.policyVersion,
        expires: updated.expires,
        state: updated.state,
        ...(updated.title ? { title: updated.title } : {}),
      };
    },
    revoke(_owner, bindingId, grantId) {
      const route = byId.get(bindingId);
      if (!route) return false;
      const ok = notebookStore.retire(route.recipient.binding, grantId);
      if (ok) {
        notebookChangeBus.emit({ kind: 'revoked', grantId });
        audit.record({
          event: 'notebook_revoke',
          bindingId: route.recipient.binding.bindingId,
          hubId: route.recipient.actor.issuer,
          ...(route.label ? { hubLabel: route.label } : {}),
          actorSubject: route.recipient.actor.subject,
          grantId,
          action: 'revoke',
          textChars: 0,
          mediaCount: 0,
          status: 200,
        });
      }
      return ok;
    },
  };
  const server = peerServer(identity(config), registry, handlePeer);
  server.on('listening', () => {
    const tick = () => {
      for (const recipient of registry.list()) {
        try { renewShares(recipient, owner, invites, approved); }
        catch { /* A failed renewal leaves the existing deadline in force. */ }
      }
    };
    tick();
    const timer = setInterval(tick, MAX_LEASE_MS / 5).unref();
    server.once('close', () => clearInterval(timer));
  });
  const notifyNotebookUpdated = (target: { kind: 'hub' | 'session'; targetId: string }) => {
    notebookChangeBus.emit({ kind: 'update', targetKind: target.kind, targetId: target.targetId });
  };
  const verifyPeerSignature = createPeerSignatureVerifier(registry);
  const handleSignedPeer = (req: Request) => handleSignedPeerHttp(req, verifyPeerSignature, handlePeer);
  return { management, notebookManagement, notifyNotebookUpdated, server, handleSignedPeer, execution };
}

export async function startFederation(options: NonNullable<ServerConfig['federation']>, hubId: string,
  source?: LocalPublication, runtimeOpts?: { relayOrigin?: string; extraCa?: Buffer }) {
  const config = JSON.parse(file(options.file).toString('utf8')) as Settings;
  const db = new DatabaseSync(options.database);
  let publisher: ReturnType<typeof preparePublisher> | undefined;
  const peers: ImportPeer[] = [];
  const stop = new AbortController();
  async function close() {
    if (stop.signal.aborted) return;
    stop.abort();
    const server = publisher?.server;
    if (server?.listening) await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await publisher?.execution?.close();
    for (const entry of peers) {
      (entry.dispatch as { destroy?: () => void }).destroy?.();
    }
    db.close();
  }
  try {
    db.exec('CREATE TABLE IF NOT EXISTS federation_instance (id INTEGER PRIMARY KEY, hub TEXT NOT NULL)');
    db.prepare('INSERT OR IGNORE INTO federation_instance VALUES(1,?)').run(identifier(hubId));
    if (db.prepare('SELECT hub FROM federation_instance WHERE id=1').get()?.hub !== hubId)
      throw Error('Federation instance mismatch');
    const pairingStore = new DynamicPairingStore(db);
    const mounts = new MountStore(db, hubId);

    const staticImports = options.importEnabled ? (config.imports ?? []) : [];
    const defaultClientIdentityConfig = config.clientIdentity ?? (staticImports[0]
      ? { cert: staticImports[0].cert, key: staticImports[0].key, ca: staticImports[0].ca }
      : undefined);
    const defaultClientIdentity = defaultClientIdentityConfig ? identity(defaultClientIdentityConfig) : undefined;
    const defaultClientCertPem = defaultClientIdentityConfig ? file(defaultClientIdentityConfig.cert).toString('utf8') : undefined;

    const byId = new Map<string, ImportPeer>();
    for (const row of staticImports) {
      const peer = recipient(row, row.nodeId, hubId);
      if (byId.has(peer.binding.bindingId)) throw Error('Duplicate import');
      const entry: ImportPeer = {
        recipient: peer,
        dispatch: peerDispatch(row.origin, identity(row), { recipient: peer, certificate: file(row.certificate) }),
        origin: row.origin,
      };
      peers.push(entry);
      byId.set(peer.binding.bindingId, entry);
    }

    if (options.importEnabled && defaultClientIdentity) {
      for (const dyn of pairingStore.listImports()) {
        if (byId.has(dyn.bindingId)) continue;
        const peer: Recipient = {
          binding: { nodeId: dyn.nodeId, hubId, bindingId: dyn.bindingId },
          actor: { issuer: hubId, subject: dyn.subject },
        };
        const transport: PeerTransportMode = dyn.transport === 'https-signed' ? 'https-signed' : 'mtls';
        const entry: ImportPeer = {
          recipient: peer,
          dispatch: transport === 'https-signed'
            ? httpsSignedDispatch(dyn.origin, defaultClientIdentity, peer, runtimeOpts?.extraCa ? { extraCa: runtimeOpts.extraCa } : {})
            : peerDispatch(dyn.origin, defaultClientIdentity,
                { recipient: peer, certificate: Buffer.from(dyn.certificatePem, 'utf8') }),
          origin: dyn.origin,
          transport,
          dynamic: true,
          ...(dyn.label ? { label: dyn.label } : {}),
        };
        peers.push(entry);
        byId.set(dyn.bindingId, entry);
      }
    }

    const publish = options.exportEnabled ? config.publication : undefined;
    if (!peers.length && !publish && config.setup !== true && !defaultClientIdentity)
      throw Error('No enabled federation routes');

    if (publish) {
      if (!source) throw Error('Local Connector required');
      const rawRelayOrigin = runtimeOpts?.relayOrigin ?? publish.relayOrigin;
      const relayOrigin = rawRelayOrigin && /^https:\/\//.test(rawRelayOrigin)
        ? new URL(rawRelayOrigin).origin
        : undefined;
      publisher = preparePublisher(db, publish, source, pairingStore, relayOrigin, { mounts, peers, localHubId: hubId });
      const server = publisher.server;
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(publish.port, publish.host, () => { server.off('error', reject); resolve(); });
      });
      publisher.execution?.start();
    }

    const importManagement: ImportManagement | undefined = options.importEnabled ? {
      canAddImport: () => !!defaultClientIdentity,
      clientCertificatePem: () => defaultClientCertPem,
      addImport(input) {
        if (!defaultClientIdentity) throw new Error('Client TLS identity not configured for dynamic imports');
        if (byId.has(input.bindingId)) throw new Error('Import binding ID already exists');
        const transport: PeerTransportMode = input.transport === 'https-signed' ? 'https-signed' : 'mtls';
        const saved = pairingStore.addImport({
          ...input,
          transport,
          ...(runtimeOpts?.extraCa ? { allowLoopback: true } : {}),
        });
        const peer: Recipient = {
          binding: { nodeId: saved.nodeId, hubId, bindingId: saved.bindingId },
          actor: { issuer: hubId, subject: saved.subject },
        };
        let dispatcher: ReturnType<typeof peerDispatch>;
        try {
          dispatcher = transport === 'https-signed'
            ? httpsSignedDispatch(saved.origin, defaultClientIdentity, peer, runtimeOpts?.extraCa ? { extraCa: runtimeOpts.extraCa } : {})
            : peerDispatch(saved.origin, defaultClientIdentity,
                { recipient: peer, certificate: Buffer.from(saved.certificatePem, 'utf8') });
        } catch (error) {
          pairingStore.removeImport(saved.bindingId);
          throw error;
        }
        const entry: ImportPeer = {
          recipient: peer,
          dispatch: dispatcher,
          origin: saved.origin,
          transport,
          dynamic: true,
          ...(saved.label ? { label: saved.label } : {}),
        };
        peers.push(entry);
        byId.set(saved.bindingId, entry);
        return { binding: saved.bindingId, nodeId: saved.nodeId, origin: saved.origin, transport, ...(saved.label ? { label: saved.label } : {}) };
      },
      removeImport(bindingId, subject) {
        const idx = peers.findIndex(p => p.recipient.binding.bindingId === bindingId
          && p.recipient.actor.subject === subject && p.dynamic === true);
        if (idx === -1) return false;
        const removed = peers[idx];
        pairingStore.removeImport(bindingId);
        peers.splice(idx, 1);
        byId.delete(bindingId);
        (removed?.dispatch as { destroy?: () => void } | undefined)?.destroy?.();
        return true;
      },
    } : undefined;

    const notebookMounts = new FederationNotebookMountStore(db, hubId);
    const dispatch = async (target: ReadTarget, path: string, signal: AbortSignal, submission?: Record<string, unknown>) => {
      const peer = byId.get(target.binding.bindingId);
      if (!peer) return new Response(null, { status: 404 });
      return peer.dispatch(target, path, AbortSignal.any([signal, stop.signal]), submission);
    };
    return {
      mounts,
      notebookMounts,
      peers,
      dispatch,
      management: publisher?.management,
      notebookManagement: publisher?.notebookManagement,
      notifyNotebookUpdated: publisher?.notifyNotebookUpdated,
      importManagement,
      handleSignedPeer: publisher?.handleSignedPeer,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
