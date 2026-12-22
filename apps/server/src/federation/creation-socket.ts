import { request } from 'node:http';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { identifier } from './foundation.js';
import type { CreationProfile } from './creation.js';
import type { ConversationRow } from './read-http.js';
import type { IsolatedWorker } from './submissions.js';

export type SocketProfile = { id: string; generation: string; socket: string };

// Dedicated operator-provisioned endpoint. No shell, network fallback, shared
// credentials or native host path is passed to a recipient.
function endpoint({ id, generation, socket }: SocketProfile) {
  identifier(id);
  identifier(generation);
  if (!isAbsolute(socket) || socket.includes('\0')) throw Error('Invalid creation socket');
  async function call(path: '/create' | '/messages' | '/submit' | '/reply', input: object, signal?: AbortSignal) {
    const createdTurn = path === '/submit' && 'alias' in input && input.alias !== undefined;
    const timeout = AbortSignal.timeout(path === '/reply' ? 120000 : createdTurn ? 125000 : 3500);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const req = request({ socketPath: socket, path, agent: false, method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('error', reject);
        res.on('data', (chunk: Buffer) => {
          if ((size += chunk.length) > 4 * 1024 * 1024) res.destroy(Error('Oversized profile result'));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (res.statusCode !== 200 || data?.profile !== id || data.generation !== generation)
              throw Error('Unexpected profile response');
            resolve(data);
          } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(JSON.stringify({ profile: id, generation, ...input }));
    });
  }
  return { call, revision: createHash('sha256').update(JSON.stringify([id, generation, socket])).digest('hex') };
}

export function socketResponder(profile: SocketProfile) {
  const { call } = endpoint(profile);
  return async (turn: { alias: string; commandId: string; messageId: string; text: string }) => {
    const reply = await call('/reply', turn);
    if (reply.alias !== turn.alias || reply.commandId !== turn.commandId || reply.messageId !== turn.messageId
      || typeof reply.text !== 'string') throw Error('Unconfirmed isolated reply');
    return reply.text;
  };
}

export function socketWorker(profile: SocketProfile, alias?: string): IsolatedWorker {
  const { call, revision } = endpoint(profile);
  return {
    generation: revision,
    async accept(message) {
      const reply = await call('/submit', { ...message, alias });
      if (alias !== undefined && reply.alias !== alias) throw Error('Wrong isolated session');
      if (reply.commandId !== message.commandId || reply.messageId !== message.messageId || reply.accepted !== true)
        throw Error('Unconfirmed isolated submission');
      return message.commandId;
    },
  };
}

export function socketProfile(profile: SocketProfile): CreationProfile {
  const { call, revision } = endpoint(profile);
  return {
    id: profile.id, generation: revision,
    async create(command) {
      const data = await call('/create', command);
      if (data.commandId !== command.commandId || typeof data.alias !== 'string') throw Error('Missing confirmation');
      return { commandId: command.commandId, alias: identifier(data.alias) };
    },
    async read(target, after, limit, signal, checkpoint) {
      const alias = target.resource.alias;
      const data = await call('/messages', { alias, after, limit, checkpoint }, signal);
      if (data.alias !== alias) throw Error('Wrong projection');
      if (data.reset === true) return 'reset';
      if (!Array.isArray(data.rows) || typeof data.checkpoint !== 'string' || !/^[a-f0-9]{64}$/.test(data.checkpoint))
        throw Error('Invalid projection');
      return { rows: data.rows as ConversationRow[], checkpoint: data.checkpoint };
    },
  };
}
