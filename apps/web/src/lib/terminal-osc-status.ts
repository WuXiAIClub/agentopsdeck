export const TERMINAL_OSC_STATUS_CODE = 7501;

export type TerminalOscStatusState = 'working' | 'done' | 'attention' | 'error';

export type TerminalOscStatus = {
  state: TerminalOscStatusState;
  detail?: string;
};

export type TerminalOscParseResult =
  | { kind: 'set'; status: TerminalOscStatus }
  | { kind: 'clear' }
  | { kind: 'ignore' };

const MAX_DETAIL_LENGTH = 120;

const STATE_ALIASES: Record<string, TerminalOscStatusState | 'clear'> = {
  working: 'working',
  busy: 'working',
  running: 'working',
  active: 'working',
  in_progress: 'working',
  inprogress: 'working',
  thinking: 'working',
  done: 'done',
  idle: 'done',
  ready: 'done',
  complete: 'done',
  completed: 'done',
  finished: 'done',
  attention: 'attention',
  waiting: 'attention',
  needs_input: 'attention',
  needsinput: 'attention',
  input: 'attention',
  permission: 'attention',
  prompt: 'attention',
  question: 'attention',
  approval: 'attention',
  error: 'error',
  failed: 'error',
  failure: 'error',
  clear: 'clear',
  reset: 'clear',
  none: 'clear',
  off: 'clear',
};

function sanitizeDetail(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_DETAIL_LENGTH ? `${cleaned.slice(0, MAX_DETAIL_LENGTH - 1)}…` : cleaned;
}

function normalizeState(raw: string | undefined): TerminalOscStatusState | 'clear' | undefined {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return STATE_ALIASES[key];
}

function parseJsonPayload(trimmed: string): TerminalOscParseResult | undefined {
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'ignore' };
    const rawState = typeof parsed.status === 'string'
      ? parsed.status
      : typeof parsed.state === 'string'
        ? parsed.state
        : undefined;
    const state = normalizeState(rawState);
    if (!state) return { kind: 'ignore' };
    if (state === 'clear') return { kind: 'clear' };
    const rawDetail = typeof parsed.message === 'string'
      ? parsed.message
      : typeof parsed.detail === 'string'
        ? parsed.detail
        : typeof parsed.label === 'string'
          ? parsed.label
          : undefined;
    const detail = sanitizeDetail(rawDetail);
    return { kind: 'set', status: detail ? { state, detail } : { state } };
  } catch {
    return { kind: 'ignore' };
  }
}

function parseKeyValuePayload(parts: string[]): TerminalOscParseResult | undefined {
  if (!parts.some(part => part.includes('='))) return undefined;
  let rawState: string | undefined;
  let rawDetail: string | undefined;
  for (const part of parts) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim().toLowerCase();
    const value = part.slice(separator + 1).trim();
    if (key === 'status' || key === 'state') rawState = value;
    else if (key === 'message' || key === 'detail' || key === 'label' || key === 'text') rawDetail = value;
  }
  const state = normalizeState(rawState);
  if (!state) return { kind: 'ignore' };
  if (state === 'clear') return { kind: 'clear' };
  const detail = sanitizeDetail(rawDetail);
  return { kind: 'set', status: detail ? { state, detail } : { state } };
}

export function parseTerminalOsc7501(data: string): TerminalOscParseResult {
  if (typeof data !== 'string') return { kind: 'ignore' };
  const trimmed = data.trim();
  if (!trimmed) return { kind: 'clear' };

  const jsonResult = parseJsonPayload(trimmed);
  if (jsonResult) return jsonResult;

  const semicolonParts = trimmed.split(';');
  const kvResult = parseKeyValuePayload(semicolonParts);
  if (kvResult) return kvResult;

  let head = semicolonParts[0] ?? '';
  let tail = semicolonParts.length > 1 ? semicolonParts.slice(1).join(';') : undefined;
  if (tail === undefined) {
    const colonIndex = head.indexOf(':');
    if (colonIndex > 0) {
      tail = head.slice(colonIndex + 1);
      head = head.slice(0, colonIndex);
    }
  }

  const state = normalizeState(head);
  if (!state) return { kind: 'ignore' };
  if (state === 'clear') return { kind: 'clear' };
  const detail = sanitizeDetail(tail);
  return { kind: 'set', status: detail ? { state, detail } : { state } };
}

export type TerminalOscStatusLabelKey = 'Working' | 'Done' | 'Needs input' | 'Error';

export function terminalOscStatusLabelKey(state: TerminalOscStatusState): TerminalOscStatusLabelKey {
  if (state === 'working') return 'Working';
  if (state === 'done') return 'Done';
  if (state === 'attention') return 'Needs input';
  return 'Error';
}

/** Answer to `OSC 7501 ; ? ST` (rev 0.4). Fixed text: report data is never echoed back. */
export const TERMINAL_OSC_STATUS_QUERY_REPLY = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';
