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
  epoch: () => number, enabled = false, write?: (path: string, signal: AbortSignal, body?: object) => Promise<unknown>) {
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
  async function send(path: string, signal: AbortSignal, body?: object) {
    if (!enabled || !write) throw new Error('Sharing disabled');
    check(signal);
    const response = await write(base + path, signal, body);
    check(signal);
    record(response);
    return response;
  }
  return {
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
      const { grant, version } = state;
      if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return;
      mountId(grant);
      const source = label(state.source);
      let budget;
      if (state.budget !== undefined) {
        record(state.budget);
        const { payer, remaining, turnsPerDay } = state.budget;
        if (typeof remaining !== 'number' || typeof turnsPerDay !== 'number' || !Number.isSafeInteger(remaining)
          || !Number.isSafeInteger(turnsPerDay) || turnsPerDay < 1 || remaining < 0 || remaining > turnsPerDay)
          throw Error('Invalid shared budget');
        budget = { payer: label(payer), remaining, turnsPerDay };
      }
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
        } };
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
          aliases: item.aliases.map(label), shares: item.shares.map((row: unknown) => {
            record(row);
            mountId(row.id);
            if (!Number.isSafeInteger(row.expires) || (row.state !== 'pending' && row.state !== 'accepted'))
              throw new Error('Invalid invitation');
            return { id: row.id, alias: label(row.alias), expires: Number(row.expires), accepted: row.state === 'accepted',
              requested: row.requested === true };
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
        const title = item.publisher ? label(item.publisher) + ' · ' + label(item.alias) : undefined;
        if (search && !(title ?? previous.slice(0, 8)).toLowerCase().includes(search.trim().toLowerCase())) continue;
        sessions.push({ kind: 'mounted', mountId: previous, readOnly: true,
          ...(title ? { label: title } : {}) });
      }
      return { sessions, cursor };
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
