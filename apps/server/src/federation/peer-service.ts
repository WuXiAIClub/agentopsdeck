import { peerServer, type PeerIdentity, type PeerRoute } from './peer-transport.js';
import { publisherHttp } from './invitation-http.js';
import { readHttp, type ConversationReader } from './read-http.js';
import { MAX_LEASE_MS, type ReadAuthority } from './read-authority.js';
import type { Recipient } from './invitations.js';
import type { Invitations } from './invitations.js';
import type { Submissions } from './submissions.js';
import { TurnAuthorizationError } from '../commands/turn-queue.js';

export function renewShares(peer: Recipient, owner: ReadAuthority, invites: Invitations,
  approvedUntil: (id: string) => number | undefined, now = Date.now()) {
  for (const row of invites.active(peer)) {
    if (row.state !== 'accepted') continue;
    const target = owner.resolve(peer.binding, peer.actor, row.id);
    if (!target || target.resource.alias !== row.alias) continue;
    const lease = owner.current(target);
    const expires = Math.min(approvedUntil(row.id) ?? 0, row.expires);
    if (!expires || !lease || expires <= now || expires < lease.deadline) {
      owner.revoke(peer.binding, row.id);
      continue;
    }
    if (lease.deadline - now <= MAX_LEASE_MS / 2 && lease.deadline < expires) {
      owner.apply(target, lease.revision, Math.min(now + MAX_LEASE_MS, expires), expires);
    }
  }
}

export function publicationServer(identity: PeerIdentity, peers: readonly PeerRoute[], owner: ReadAuthority,
  invites: Invitations, approvedUntil: (id: string) => number | undefined, reader: ConversationReader,
  layouts?: (peer: Recipient) => unknown, submissions?: Submissions) {
  const server = peerServer(identity, peers, (peer, req) => {
    if (layouts && new URL(req.url).pathname === '/layouts') return Response.json(layouts(peer));
    const submit = new URL(req.url).pathname.endsWith('/submit');
    if (req.method === 'POST' && !submit) return publisherHttp(invites, owner, async () => peer, approvedUntil).fetch(req);
    const grant = new URL(req.url).pathname.split('/')[2]!;
    const target = owner.resolve(peer.binding, peer.actor, grant);
    const allowed = () => target && Math.min(invites.deadline(grant, peer), approvedUntil(grant) ?? 0) > Date.now();
    if (!allowed()) return new Response(null, { status: 404 });
    if (submit) {
      if (!submissions || !target) return new Response(null, { status: 404 });
      return req.json().catch(() => null).then(async data => {
        if (!data || Object.keys(data).sort().join(',') !== 'requestId,text,version'
          || typeof data.requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(data.requestId)
          || !Number.isSafeInteger(data.version) || data.version < 1
          || typeof data.text !== 'string' || !data.text.trim() || Buffer.byteLength(data.text) > 65536)
          return new Response(null, { status: 400 });
        try {
          const receipt = await submissions.send(target, data.version, data.requestId, data.text, allowed);
          return Response.json(receipt, { status: 202 });
        } catch (error) {
          if (error instanceof TurnAuthorizationError) return new Response(null, { status: 404 });
          if (error instanceof Error && error.message === 'Request ID conflict') return new Response(null, { status: 409 });
          throw error;
        }
      });
    }
    return Promise.resolve(readHttp(owner, async () => target, reader).fetch(req))
      .then(response => allowed() ? response : new Response(null, { status: 404 }));
  });
  server.on('listening', () => {
    const tick = () => {
      for (const { recipient } of peers) {
        try { renewShares(recipient, owner, invites, approvedUntil); }
        catch { /* A failed renewal leaves the existing deadline in force. */ }
      }
    };
    tick();
    const timer = setInterval(tick, MAX_LEASE_MS / 5).unref();
    server.once('close', () => clearInterval(timer));
  });
  return server;
}
