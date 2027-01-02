export const A2A_TOOL_PEERS = 'aod_project_peers';
export const A2A_TOOL_DELEGATE = 'aod_delegate_task';
export const A2A_TOOL_SEND_INPUT = 'aod_send_subagent_input';
export const A2A_TOOL_MANAGE = 'aod_manage_subagent';

export const a2aToolNames = [
  A2A_TOOL_PEERS,
  A2A_TOOL_DELEGATE,
  A2A_TOOL_SEND_INPUT,
  A2A_TOOL_MANAGE,
] as const;

export type A2AToolName = typeof a2aToolNames[number];

const A2A_MODES = ['subagent', 'handover'] as const;
const A2A_TARGET_RUNTIMES = ['codex', 'antigravity', 'claude-code', 'ghcp', 'hermes'] as const;
const A2A_PERMISSION_TIERS = ['read-only', 'workspace-auto', 'full-auto'] as const;
const A2A_MANAGE_ACTIONS = ['status', 'cancel', 'close'] as const;

export const a2aToolSpecs: Record<A2AToolName, {
  description: string;
  inputSchema: Record<string, unknown>;
}> = {
  [A2A_TOOL_PEERS]: {
    description: 'List active peer runtimes and slots available in the current workspace project for A2A delegation or handover.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  [A2A_TOOL_DELEGATE]: {
    description: 'Delegate a bounded task to a peer runtime slot as a subagent or handover.',
    inputSchema: {
      type: 'object',
      required: ['mode', 'targetRuntime', 'role', 'goal'],
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: [...A2A_MODES] },
        targetRuntime: { type: 'string', enum: [...A2A_TARGET_RUNTIMES] },
        targetEnvId: { type: 'string', maxLength: 128 },
        slotId: { type: 'string', maxLength: 128 },
        role: { type: 'string', maxLength: 80 },
        goal: { type: 'string', maxLength: 16000 },
        contextSummary: { type: 'string', maxLength: 32000 },
        permissionTier: { type: 'string', enum: [...A2A_PERMISSION_TIERS] },
        wait: { type: 'boolean' },
        transferPaths: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
        returnPaths: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
        reuseChildSessionId: { type: 'string', maxLength: 128 },
      },
    },
  },
  [A2A_TOOL_SEND_INPUT]: {
    description: 'Send follow-up input to an active delegated subagent task.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'message'],
      additionalProperties: false,
      properties: {
        taskId: { type: 'string', maxLength: 128 },
        message: { type: 'string', maxLength: 16000 },
        wait: { type: 'boolean' },
      },
    },
  },
  [A2A_TOOL_MANAGE]: {
    description: 'Query status, cancel, or close an existing delegated subagent task.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'action'],
      additionalProperties: false,
      properties: {
        taskId: { type: 'string', maxLength: 128 },
        action: { type: 'string', enum: [...A2A_MANAGE_ACTIONS] },
      },
    },
  },
};

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VALID_PATH_TRAVERSAL_RE = /(^|[\\/])\.\.([\\/]|$)/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyId(value: unknown, maxLength = 128): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= maxLength
    && !CONTROL_CHAR_RE.test(value);
}

function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) return false;
  if (CONTROL_CHAR_RE.test(value)) return false;
  if (VALID_PATH_TRAVERSAL_RE.test(value)) return false;
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false;
  return true;
}

function isSafePathList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 32) return false;
  return value.every(isSafeRelativePath);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).every(key => allowed.includes(key));
}

export function validA2AToolName(value: unknown): value is A2AToolName {
  return typeof value === 'string' && a2aToolNames.some(name => name === value);
}

export function validA2AToolInput(name: A2AToolName, input: unknown): boolean {
  if (!isPlainObject(input)) return false;

  if (name === A2A_TOOL_PEERS) {
    return Object.keys(input).length === 0;
  }

  if (name === A2A_TOOL_DELEGATE) {
    const allowed = [
      'mode', 'targetRuntime', 'targetEnvId', 'slotId', 'role', 'goal',
      'contextSummary', 'permissionTier', 'wait', 'transferPaths', 'returnPaths',
      'reuseChildSessionId',
    ];
    if (!hasOnlyKeys(input, allowed)) return false;

    if (typeof input.mode !== 'string' || !A2A_MODES.some(m => m === input.mode)) return false;
    if (typeof input.targetRuntime !== 'string' || !A2A_TARGET_RUNTIMES.some(r => r === input.targetRuntime)) return false;
    if (typeof input.role !== 'string' || input.role.trim().length === 0 || input.role.length > 80 || CONTROL_CHAR_RE.test(input.role)) return false;
    if (typeof input.goal !== 'string' || input.goal.trim().length === 0 || input.goal.length > 16000) return false;

    if (input.targetEnvId !== undefined && !isNonEmptyId(input.targetEnvId)) return false;
    if (input.slotId !== undefined && !isNonEmptyId(input.slotId)) return false;
    if (input.contextSummary !== undefined && (typeof input.contextSummary !== 'string' || input.contextSummary.length > 32000)) return false;
    if (input.permissionTier !== undefined && (typeof input.permissionTier !== 'string' || !A2A_PERMISSION_TIERS.some(t => t === input.permissionTier))) return false;
    if (input.wait !== undefined && typeof input.wait !== 'boolean') return false;
    if (input.transferPaths !== undefined && !isSafePathList(input.transferPaths)) return false;
    if (input.returnPaths !== undefined && !isSafePathList(input.returnPaths)) return false;
    if (input.reuseChildSessionId !== undefined && !isNonEmptyId(input.reuseChildSessionId)) return false;

    return true;
  }

  if (name === A2A_TOOL_SEND_INPUT) {
    if (!hasOnlyKeys(input, ['taskId', 'message', 'wait'])) return false;
    if (!isNonEmptyId(input.taskId)) return false;
    if (typeof input.message !== 'string' || input.message.trim().length === 0 || input.message.length > 16000) return false;
    if (input.wait !== undefined && typeof input.wait !== 'boolean') return false;
    return true;
  }

  if (name === A2A_TOOL_MANAGE) {
    if (!hasOnlyKeys(input, ['taskId', 'action'])) return false;
    if (!isNonEmptyId(input.taskId)) return false;
    if (typeof input.action !== 'string' || !A2A_MANAGE_ACTIONS.some(a => a === input.action)) return false;
    return true;
  }

  return false;
}

const DIRECTIVE_BLOCK_RE = /```aod-a2a[ \t]*\r?\n([\s\S]*?)```/g;
const MAX_DIRECTIVES_PER_MESSAGE = 4;

export function parseA2ADirectiveFallback(text: string): Array<{ tool: A2AToolName; input: Record<string, unknown> }> {
  if (!text) return [];
  const results: Array<{ tool: A2AToolName; input: Record<string, unknown> }> = [];
  DIRECTIVE_BLOCK_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = DIRECTIVE_BLOCK_RE.exec(text)) !== null && results.length < MAX_DIRECTIVES_PER_MESSAGE) {
    const raw = match[1]?.trim();
    if (!raw || raw.length > 65536) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;
    const tool = parsed.tool;
    const input = parsed.input;
    if (!validA2AToolName(tool) || !validA2AToolInput(tool, input)) continue;
    results.push({ tool, input: input as Record<string, unknown> });
  }

  return results;
}
