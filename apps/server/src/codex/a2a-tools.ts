import { validBoardUuid } from '@agentopsdeck/shared';
import {
  a2aToolNames,
  a2aToolSpecs,
  validA2AToolInput,
  validA2AToolName,
  type A2AToolName,
} from '../tools/a2a-tool-specs.js';
import { loadWorkerA2ATools } from '../tools/a2a-worker-bridge.js';

/** Fixed tool definitions enrolled at thread/start; zero credentials or endpoints reach the model. */
export const codexA2AToolSpecs = a2aToolNames.map(name => ({
  type: 'function',
  name,
  description: a2aToolSpecs[name].description,
  inputSchema: a2aToolSpecs[name].inputSchema,
}));

type ToolCall = {
  threadId: string;
  turnId: string;
  callId: string;
  namespace: null;
  tool: A2AToolName;
  arguments: unknown;
};
type Turn = {
  active: (turnId: string) => boolean | Promise<boolean>;
  abort: AbortController;
  seen: Set<string>;
  inFlight: number;
  pending: Set<Promise<unknown>>;
};

const bounded = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v);

export function isCodexA2AToolCall(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return validA2AToolName((value as { tool?: unknown }).tool);
}

function validCall(v: unknown): v is ToolCall {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const c = v as ToolCall;
  return validBoardUuid(c.threadId)
    && bounded(c.turnId)
    && bounded(c.callId)
    && (c.namespace === null || c.namespace === undefined)
    && validA2AToolName(c.tool)
    && validA2AToolInput(c.tool, c.arguments);
}

const formatResult = (value: Record<string, unknown>) => ({
  contentItems: [{ type: 'inputText' as const, text: JSON.stringify(value) }],
  success: !value.error,
});

/**
 * Per-turn host bridge for Codex `dynamicTools` A2A invocations.
 * Mirrors CodexBoardTools authority fencing, deduplication by callId, and drain safety.
 */
export class CodexA2ATools {
  private readonly turns = new Map<string, Turn>();
  private readonly pending = new Set<Promise<unknown>>();
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    private readonly directory: string | undefined,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  get available(): boolean {
    return Boolean(this.directory) && !this.closed;
  }

  begin(threadId: string, active: (turnId: string) => boolean | Promise<boolean>): () => Promise<void> {
    this.stop(threadId);
    const turn: Turn = { active, abort: new AbortController(), seen: new Set(), inFlight: 0, pending: new Set() };
    if (this.directory && !this.closed && validBoardUuid(threadId)) this.turns.set(threadId, turn);
    return () => {
      turn.abort.abort();
      if (this.turns.get(threadId) === turn) this.turns.delete(threadId);
      return Promise.allSettled([...turn.pending]).then(() => {});
    };
  }

  stop(threadId: string): void {
    const turn = this.turns.get(threadId);
    turn?.abort.abort();
    this.turns.delete(threadId);
  }

  reset(): void {
    for (const id of this.turns.keys()) this.stop(id);
  }

  close(): Promise<void> {
    this.closed = true;
    this.reset();
    return this.closing ??= Promise.allSettled([...this.pending]).then(() => {});
  }

  invoke(value: unknown): Promise<{ contentItems: Array<{ type: 'inputText'; text: string }>; success: boolean }> {
    if (this.closed || this.pending.size >= 16) {
      return Promise.resolve(formatResult({ error: 'A2A tool unavailable or request budget exceeded' }));
    }
    let snapshot: unknown;
    try { snapshot = structuredClone(value); }
    catch { return Promise.resolve(formatResult({ error: 'A2A tool unavailable or invalid input' })); }
    const turn = validCall(snapshot) ? this.turns.get(snapshot.threadId) : undefined;
    const task = Promise.resolve().then(() => this.run(snapshot, turn));
    const release = () => { this.pending.delete(drain); turn?.pending.delete(drain); };
    const drain = task.then(release, release);
    this.pending.add(drain);
    turn?.pending.add(drain);
    return task;
  }

  private async run(value: unknown, turn: Turn | undefined) {
    if (this.closed || !this.directory || !validCall(value)) {
      return formatResult({ error: 'A2A tool unavailable or invalid input' });
    }
    const call = value;
    const local = () => !this.closed && !!turn && this.turns.get(call.threadId) === turn && !turn.abort.signal.aborted;
    const current = async () => {
      try { return local() && await turn!.active(call.turnId) === true && local(); }
      catch { return false; }
    };
    if (!turn || !local()) return formatResult({ error: 'A2A tool is not authorized for this active turn' });
    if (turn.seen.has(call.callId)) return formatResult({ error: 'Duplicate A2A tool call rejected; inspect status before retrying' });
    if (turn.seen.size >= 256) return formatResult({ error: 'A2A tool request budget exceeded' });
    turn.seen.add(call.callId);
    if (turn.inFlight >= 4) return formatResult({ error: 'Too many concurrent A2A calls', status: 429 });
    turn.inFlight++;
    let worker;
    try {
      if (!await current()) return formatResult({ error: 'A2A tool is not authorized for this active turn' });
      worker = await loadWorkerA2ATools(this.directory, 'codex', call.threadId, current, this.fetcher);
      if (!worker || !await current()) return formatResult({ error: 'A2A lease unavailable or expired' });
      return formatResult(await worker.invoke(call.tool, call.arguments, turn.abort.signal, call.callId));
    } catch {
      return formatResult({ error: 'A2A lease unavailable or expired' });
    } finally {
      worker?.close();
      turn.inFlight--;
    }
  }
}

export { a2aToolNames };
