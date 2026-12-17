const root = '/api/hub/v1/federation/mounts';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
export type MountedSession = { kind: 'mounted'; mountId: string; readOnly: true; label?: string };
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

// Create per signed-in view. No requests on construction and no persistent transcript cache.
export function mountedSessions(read: (path: string, signal: AbortSignal) => Promise<unknown>,
  epoch: () => number, enabled = false, write?: typeof read) {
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
  async function send(path: string, signal: AbortSignal) {
    if (!enabled || !write) throw new Error('Sharing disabled');
    check(signal);
    const response = await write(base + path, signal);
    check(signal);
    record(response);
    return response;
  }
  return {
    async settings(signal: AbortSignal) {
      const [sources, targets] = await Promise.all([get(base + '/publishers', signal), get(base + '/sharing', signal)]);
      if (!Array.isArray(sources.publishers) || !Array.isArray(targets.recipients)) throw new Error('Invalid pairs');
      const recipients = targets.recipients.map((item: unknown) => {
        record(item);
        if (!Array.isArray(item.aliases) || !Array.isArray(item.shares)) throw new Error('Invalid recipient');
        return { binding: label(item.binding), hub: label(item.hub), subject: label(item.subject),
          aliases: item.aliases.map(label), shares: item.shares.map((row: unknown) => {
            record(row);
            mountId(row.id);
            if (!Number.isSafeInteger(row.expires) || (row.state !== 'pending' && row.state !== 'accepted'))
              throw new Error('Invalid invitation');
            return { id: row.id, alias: label(row.alias), expires: Number(row.expires), accepted: row.state === 'accepted' };
          }) };
      });
      return { publishers: sources.publishers.map(label), recipients, hub: label(targets.hub),
        subject: label(targets.subject), node: targets.node === undefined ? undefined : label(targets.node) };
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
    async directory(signal: AbortSignal, after?: string) {
      const sessions: MountedSession[] = [];
      if (!enabled) return { sessions, cursor: undefined };
      if (after !== undefined) mountId(after);
      const data = await get(root + (after ? '?after=' + after : ''), signal);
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
        sessions.push({ kind: 'mounted', mountId: previous, readOnly: true,
          ...(item.publisher ? { label: label(item.publisher) + ' · ' + label(item.alias) } : {}) });
      }
      return { sessions, cursor };
    },
    async messages(id: string, signal: AbortSignal, position?: Position) {
      if (!enabled) throw new Error('Sharing disabled');
      mountId(id);
      if (position && (!Number.isSafeInteger(position.cursor) || position.cursor < 0 || !digest.test(position.checkpoint)))
        throw new Error('Invalid position');
      const query = position ? '?after=' + position.cursor + '&checkpoint=' + position.checkpoint : '';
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
