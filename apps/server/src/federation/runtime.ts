import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { createSecureContext } from 'node:tls';
import type { ServerConfig } from '../config.js';
import type { DeckStore } from '../projection/deck-store.js';
import { bindingKey, identifier, principalKey } from './foundation.js';
import { Invitations, type Recipient } from './invitations.js';
import { PublishedSessions, deckReader } from './deck-reader.js';
import { ReadAuthority, type ReadTarget } from './read-authority.js';
import { MountStore } from './mount-store.js';
import { Layouts, shape } from './layouts.js';
import { encodeHubSessionId } from '../hub/session-id.js';
import { peerDispatch } from './peer-transport.js';
import { publicationServer } from './peer-service.js';
import type { ImportPeer, Management } from './member-http.js';

import { isolatedExecution } from './isolated-execution.js';
import { CreationOffers, type CreationProfile } from './creation.js';
import { socketProfile, socketWorker, type SocketProfile } from './creation-socket.js';
export type LocalPublication = { nodeId: string; connectionId: string; deck: DeckStore; ready(key: string): boolean;
  standalone?: boolean;
  isolatedExecution?: ReturnType<typeof isolatedExecution>;
  creationProfiles?: readonly CreationProfile[];
};
type Identity = { cert: string; key: string; ca: string };
type Pair = { bindingId: string; subject: string; certificate: string };
type Settings = {
  setup?: boolean;
  imports?: (Pair & Identity & { origin: string; nodeId: string })[];
  publication?: Identity & { host: string; port: number;
    offers?: { id: string; binding: string; alias: string; expires: number }[];
    creationProfiles?: (SocketProfile & { allowParticipation?: boolean })[];
    executionProfiles?: (SocketProfile & { sessionKey: string; budget?: { payer: string; turnsPerDay: number } })[];
    recipients: (Pair & { hubId: string; sessions: Record<string, string> })[] };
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

function preparePublisher(db: DatabaseSync, config: NonNullable<Settings['publication']>, source: LocalPublication) {
  if (!isIP(config.host) || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
    throw Error('Invalid publication listener');
  const invites = new Invitations(db);
  const owner = new ReadAuthority(db, source.nodeId);
  const aliases = new PublishedSessions(db);
  const layouts = new Layouts(db);
  const routes = config.recipients.map(row => {
    const peer = recipient(row, source.nodeId, row.hubId);
    owner.bind(peer.binding);
    if (!row.sessions || Array.isArray(row.sessions) || typeof row.sessions !== 'object')
      throw Error('Invalid publication');
    for (const [alias, key] of Object.entries(row.sessions)) {
      if (typeof key !== 'string') throw Error('Invalid session key');
      aliases.publish(peer.binding, segment(alias), key);
    }
    return { recipient: peer, certificate: file(row.certificate), aliases: Object.keys(row.sessions) };
  });
  const byId = new Map(routes.map(row => [row.recipient.binding.bindingId, row]));
  if (!routes.length || byId.size !== routes.length) throw Error('Invalid publication pairs');
  if (source.standalone) {
    if (!Array.isArray(config.offers) || config.creationProfiles?.length) throw Error('Read-only connector offers required');
    new Invitations(db).reconcile(config.offers.map(entry => {
      const route = byId.get(entry.binding);
      if (!route?.aliases.includes(entry.alias)) throw Error('Unknown connector offer');
      return { ...entry, peer: route.recipient };
    }));
  }
  const workers = new Map<string, ReturnType<typeof socketWorker>>();
  const endpoints = new Set<string>();
  const limits = new Map<string, number>();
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
    const profile = access && writable.get(access.profile);
    return profile && access ? socketWorker(profile, access.native) : undefined;
  }
  const factory = source.isolatedExecution ?? (workers.size || writable.size
    ? isolatedExecution(source.nodeId, key => workers.get(key) ?? createdWorker(key), t => 'created:' + t.grantId)
    : undefined);
  const execution = factory?.(db, aliases, target => {
    const route = byId.get(target.binding.bindingId);
    return !!route && (target.resource.alias === 'created-' + target.grantId
      ? !!creation?.access(route.recipient, target.grantId) : route.aliases.includes(target.resource.alias))
      && bindingKey(route.recipient.binding) === bindingKey(target.binding)
      && principalKey(route.recipient.actor) === principalKey(target.actor)
      && invites.deadline(target.grantId, route.recipient) > Date.now();
  });
  const hasCreationHistory = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='federation_creation'").get();
  const profiles = [...(source.creationProfiles ?? []), ...(config.creationProfiles ?? []).map(socketProfile)];
  if (profiles.some(p => !p.read || segment(p.id) !== p.id)) throw Error('Incomplete creation profile');
  const creation = profiles.length || hasCreationHistory ? new CreationOffers(db, source.nodeId, profiles,
    peer => {
      const current = byId.get(peer.binding.bindingId)?.recipient;
      return !!current && bindingKey(current.binding) === bindingKey(peer.binding)
        && principalKey(current.actor) === principalKey(peer.actor)
        && !!db.prepare('SELECT 1 FROM federation_bindings WHERE id=? AND retired=0').get(bindingKey(peer.binding));
    }) : undefined;
  db.exec('CREATE TABLE IF NOT EXISTS federation_contacts (identity TEXT PRIMARY KEY, category TEXT NOT NULL)');
  const contactKey = (owner: string, peer: Recipient) =>
    JSON.stringify([owner, bindingKey(peer.binding), principalKey(peer.actor)]);
  const lookup = db.prepare('SELECT category FROM federation_contacts WHERE identity=?');
  db.exec('CREATE TABLE IF NOT EXISTS federation_requests (grant_id TEXT PRIMARY KEY)');
  db.exec(`CREATE TRIGGER IF NOT EXISTS federation_clear_requests AFTER UPDATE OF state ON federation_invitations
    WHEN NEW.state='retired' BEGIN DELETE FROM federation_requests WHERE grant_id=NEW.id; END;`);
  const requested = db.prepare('SELECT 1 FROM federation_requests WHERE grant_id=?');
  const connected = (peer: Recipient) => !!db.prepare('SELECT 1 FROM federation_bindings WHERE id=? AND retired=0')
    .get(bindingKey(peer.binding));
  const liveRoutes = () => routes.filter(row => connected(row.recipient));
  for (const { recipient } of routes) if (!connected(recipient)) byId.delete(recipient.binding.bindingId);
  const management: Management = {
    disconnect(hub, snapshot) {
      const affected = liveRoutes().filter(row => row.recipient.actor.issuer === hub);
      const keys = affected.map(({ recipient }) => JSON.stringify([recipient.binding.bindingId, recipient.actor.subject]));
      if (!keys.length || JSON.stringify(keys.sort()) !== JSON.stringify(snapshot.sort())) return false;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const { recipient } of affected) {
          creation?.disconnect(recipient);
          for (const row of invites.active(recipient)) invites.retire(row.id);
          owner.retire(recipient.binding);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      for (const { recipient } of affected) byId.delete(recipient.binding.bindingId);
      return true;
    },
    withdraw(hub, subject, ids) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = routes.flatMap(({ recipient }) => recipient.actor.issuer === hub &&
          (subject === null || recipient.actor.subject === subject)
          ? invites.active(recipient).map(({ id }) => ({ id, recipient })) : []);
        const expected = new Set(ids);
        if (expected.size !== ids.length || rows.length !== ids.length || rows.some(row => !expected.has(row.id))) {
          db.exec('ROLLBACK');
          return false;
        }
        for (const { id, recipient } of rows) {
          owner.revoke(recipient.binding, id);
          if (!invites.retire(id)) throw Error('Invitation changed');
        }
        db.exec('COMMIT');
        return true;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    contact(owner, binding, hub, subject, group) {
      const peer = byId.get(binding)?.recipient;
      if (!peer || peer.actor.issuer !== hub || peer.actor.subject !== subject) return false;
      const key = contactKey(owner, peer);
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
    layoutStatus: () => liveRoutes().map(({ recipient: peer, aliases: names }) => ({
      binding: peer.binding.bindingId,
      sessions: names.map(alias => encodeHubSessionId(source.connectionId, aliases.resolve(peer.binding, alias)!)),
      layouts: layouts.list(peer).map(({ id, revision }) => ({ id, revision })),
    })),
    publish(binding, id, revision, input) {
      const route = byId.get(binding);
      if (!route) return;
      const peer = route.recipient;
      const content = input === null ? null : shape(input, ref => route.aliases.find(name =>
        encodeHubSessionId(source.connectionId, aliases.resolve(peer.binding, name)!) === ref) ?? null);
      return layouts.publish(peer, id, revision, content);
    },
    list: ownerId => liveRoutes().map(({ recipient: peer, aliases }) => ({
      group: lookup.get(contactKey(ownerId, peer))?.category,
      binding: peer.binding.bindingId, hub: peer.actor.issuer, subject: peer.actor.subject,
      aliases, shares: invites.active(peer).map(row => requested.get(row.id) ? { ...row, requested: true } : row),
    })),
    offer(binding, alias, hours) {
      const route = byId.get(binding);
      if (!route?.aliases.includes(alias) || ![1, 24, 168].includes(hours)) return;
      const key = aliases.resolve(route.recipient.binding, alias);
      if (!key || !source.deck.getSession(key)) return;
      return invites.offer(route.recipient, alias, Date.now() + hours * 3600000);
    },
    revoke(binding, id) {
      const route = byId.get(binding);
      if (!route || !invites.deadline(id, route.recipient)) return false;
      owner.revoke(route.recipient.binding, id);
      return invites.retire(id);
    },
  };
  const approved = (id: string) => {
    const row = db.prepare("SELECT binding,actor,alias,until_ms FROM federation_invitations WHERE id=? AND state!='retired'").get(id);
    if (!row) return;
    const route = routes.find(r => bindingKey(r.recipient.binding) === row.binding && principalKey(r.recipient.actor) === row.actor);
    if (!route) return;
    if (row.alias === 'created-' + id) return creation?.access(route.recipient, id)?.expires;
    if (route.aliases.includes(String(row.alias))) return Number(row.until_ms);
  };
  const server = publicationServer(identity(config), routes, owner, invites, approved,
    deckReader(source.deck, aliases, source.ready), peer => {
      const grants = new Map<string, string>();
      for (const row of invites.active(peer)) {
        if (row.state === 'accepted' && approved(row.id) && owner.resolve(peer.binding, peer.actor, row.id))
          grants.set(row.alias, row.id);
      }
      return layouts.list(peer).map(({ id, revision, content }) => ({
        id, revision, content: shape(content, alias => grants.get(alias) ?? null),
      }));
    }, execution?.submissions, creation, (peer, id) => {
      const state = management.participation?.(peer.binding.bindingId, id);
      if (!state || state === 'conflict' || !state.available || state.enabled) return false;
      db.prepare('INSERT OR IGNORE INTO federation_requests VALUES (?)').run(id);
      return true;
    }, connected);
  return { management, server, execution };
}

export async function startFederation(options: NonNullable<ServerConfig['federation']>, hubId: string,
  source?: LocalPublication) {
  const config = JSON.parse(file(options.file).toString('utf8')) as Settings;
  const peers: ImportPeer[] = options.importEnabled ? (config.imports ?? []).map(row => {
    const peer = recipient(row, row.nodeId, hubId);
    return { recipient: peer, dispatch: peerDispatch(row.origin, identity(row),
      { recipient: peer, certificate: file(row.certificate) }) };
  }) : [];
  const byId = new Map(peers.map(peer => [peer.recipient.binding.bindingId, peer]));
  if (byId.size !== peers.length) throw Error('Duplicate import');
  const publish = options.exportEnabled ? config.publication : undefined;
  if (!peers.length && !publish && config.setup !== true) throw Error('No enabled federation routes');
  const db = new DatabaseSync(options.database);
  let publisher: ReturnType<typeof preparePublisher> | undefined;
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
    db.close();
  }
  try {
    db.exec('CREATE TABLE IF NOT EXISTS federation_instance (id INTEGER PRIMARY KEY, hub TEXT NOT NULL)');
    db.prepare('INSERT OR IGNORE INTO federation_instance VALUES(1,?)').run(identifier(hubId));
    if (db.prepare('SELECT hub FROM federation_instance WHERE id=1').get()?.hub !== hubId)
      throw Error('Federation instance mismatch');
    const mounts = new MountStore(db, hubId);
    if (publish) {
      if (!source) throw Error('Local Connector required');
      publisher = preparePublisher(db, publish, source);
      const server = publisher.server;
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(publish.port, publish.host, () => { server.off('error', reject); resolve(); });
      });
      publisher.execution?.start();
    }
    const dispatch = async (target: ReadTarget, path: string, signal: AbortSignal) => {
      const peer = byId.get(target.binding.bindingId);
      if (!peer) return new Response(null, { status: 404 });
      return peer.dispatch(target, path, AbortSignal.any([signal, stop.signal]));
    };
    return { mounts, peers, dispatch, management: publisher?.management, close };
  } catch (error) {
    await close();
    throw error;
  }
}
