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

import type { Participation } from './participation.js';
import type { Submissions } from './submissions.js';
export type LocalPublication = { nodeId: string; connectionId: string; deck: DeckStore; ready(key: string): boolean;
  isolatedExecution?(db: DatabaseSync, aliases: PublishedSessions): { policy: Participation; submissions: Submissions };
};
type Identity = { cert: string; key: string; ca: string };
type Pair = { bindingId: string; subject: string; certificate: string };
type Settings = {
  setup?: boolean;
  imports?: (Pair & Identity & { origin: string; nodeId: string })[];
  publication?: Identity & { host: string; port: number;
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
    if (!owner.bind(peer.binding) || !row.sessions || Array.isArray(row.sessions) || typeof row.sessions !== 'object')
      throw Error('Invalid publication');
    for (const [alias, key] of Object.entries(row.sessions)) {
      if (typeof key !== 'string') throw Error('Invalid session key');
      aliases.publish(peer.binding, segment(alias), key);
    }
    return { recipient: peer, certificate: file(row.certificate), aliases: Object.keys(row.sessions) };
  });
  const byId = new Map(routes.map(row => [row.recipient.binding.bindingId, row]));
  if (!routes.length || byId.size !== routes.length) throw Error('Invalid publication pairs');
  const execution = source.isolatedExecution?.(db, aliases);
  const management: Management = {
    participation(binding, id, change) {
      const peer = byId.get(binding)?.recipient;
      if (!peer || !/^[a-f0-9-]{36}$/.test(id) || (approved(id) ?? 0) <= Date.now()
        || invites.deadline(id, peer) <= Date.now()) return;
      const target = owner.resolve(peer.binding, peer.actor, id);
      if (!target) return;
      if (!execution) return change ? undefined : { version: 0, enabled: false, available: false };
      if (change && !execution.policy.set(target, change.expected, change.enabled)) return 'conflict';
      return execution.policy.status(target);
    },
    layoutStatus: () => routes.map(({ recipient: peer, aliases: names }) => ({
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
    list: () => routes.map(({ recipient: peer, aliases }) => ({
      binding: peer.binding.bindingId, hub: peer.actor.issuer, subject: peer.actor.subject,
      aliases, shares: invites.active(peer),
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
    if (route?.aliases.includes(String(row.alias))) return Number(row.until_ms);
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
    }, execution?.submissions);
  return { management, server };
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
