import type {
  OrchestrationGroup,
  OrchestrationMember,
  OrchestrationTask,
} from './workspace-orchestration.js';

export type OrchestrationDirectivePriority = OrchestrationTask['priority'];

export type ParsedDispatchDirective = {
  kind: 'dispatch';
  target: string;
  title: string;
  prompt: string;
  priority?: OrchestrationDirectivePriority;
  parentTaskId?: string;
};

export type ParsedReportDirective = {
  kind: 'report';
  taskId?: string;
  status: 'completed' | 'failed';
  summary: string;
  errorMessage?: string;
};

export type ParsedOrchestrationDirective = ParsedDispatchDirective | ParsedReportDirective;

const VALID_PRIORITIES = new Set<OrchestrationDirectivePriority>(['low', 'normal', 'high', 'urgent']);
const MAX_DIRECTIVES_PER_MESSAGE = 12;

function cleanStr(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function parseDispatchObject(raw: Record<string, unknown>): ParsedDispatchDirective | undefined {
  const target = cleanStr(raw.to ?? raw.target ?? raw.toSessionId ?? raw.worker, 256);
  const title = cleanStr(raw.title, 200);
  const prompt = cleanStr(raw.prompt ?? raw.instructions ?? raw.task, 8_000);
  if (!target || !title || !prompt) return undefined;
  const rawPriority = typeof raw.priority === 'string' ? raw.priority.trim().toLowerCase() : undefined;
  const priority = rawPriority && VALID_PRIORITIES.has(rawPriority as OrchestrationDirectivePriority)
    ? (rawPriority as OrchestrationDirectivePriority)
    : undefined;
  const parentTaskId = cleanStr(raw.parentTaskId ?? raw.parent_task_id, 128);
  return {
    kind: 'dispatch',
    target,
    title,
    prompt,
    ...(priority ? { priority } : {}),
    ...(parentTaskId ? { parentTaskId } : {}),
  };
}

function parseReportObject(raw: Record<string, unknown>): ParsedReportDirective | undefined {
  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
  const status = rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'ok' || rawStatus === 'success'
    ? 'completed'
    : rawStatus === 'failed' || rawStatus === 'error'
      ? 'failed'
      : undefined;
  const summary = cleanStr(raw.summary ?? raw.result ?? raw.resultSummary, 4_000);
  if (!status || !summary) return undefined;
  const taskId = cleanStr(raw.taskId ?? raw.task_id ?? raw.id, 128);
  const errorMessage = cleanStr(raw.errorMessage ?? raw.error ?? raw.error_message, 1_000);
  return {
    kind: 'report',
    status,
    summary,
    ...(taskId ? { taskId } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  };
}

function isAttrKeyChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 45 // -
  );
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function parseInlineAttributes(attrText: string): Record<string, string> {
  const result: Record<string, string> = {};
  const len = attrText.length;
  let cursor = 0;
  while (cursor < len) {
    while (cursor < len && isWhitespaceCode(attrText.charCodeAt(cursor))) cursor += 1;
    const keyStart = cursor;
    while (cursor < len && isAttrKeyChar(attrText.charCodeAt(cursor))) cursor += 1;
    if (cursor === keyStart) {
      cursor += 1;
      continue;
    }
    const key = attrText.slice(keyStart, cursor);
    while (cursor < len && isWhitespaceCode(attrText.charCodeAt(cursor))) cursor += 1;
    if (cursor >= len || attrText.charCodeAt(cursor) !== 61) continue; // '='
    cursor += 1;
    while (cursor < len && isWhitespaceCode(attrText.charCodeAt(cursor))) cursor += 1;
    if (cursor >= len) break;
    const quote = attrText.charCodeAt(cursor);
    if (quote === 34 || quote === 39) {
      const closeIdx = attrText.indexOf(String.fromCharCode(quote), cursor + 1);
      if (closeIdx === -1) break;
      result[key] = attrText.slice(cursor + 1, closeIdx);
      cursor = closeIdx + 1;
    } else {
      const valStart = cursor;
      while (cursor < len && !isWhitespaceCode(attrText.charCodeAt(cursor)) && attrText.charCodeAt(cursor) !== 93) {
        cursor += 1;
      }
      result[key] = attrText.slice(valStart, cursor);
    }
  }
  return result;
}

/**
 * Parses universal AgentOpsDeck orchestration directives from any agent's text output
 * (Codex, Antigravity, Claude Code, Copilot, etc.) using linear-time scanning.
 */

const LOOSE_KEY_PATTERN = /"(to|target|sessionId|session_id|title|prompt|instructions|message|priority|taskId|task_id|id|status|summary|result|resultSummary|errorMessage|error|error_message)"\s*:\s*"/g;

function unescapeLooseJsonString(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function parseLooseDirectiveObject(body: string): Record<string, string> | undefined {
  const trimmed = body.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  const matches: Array<{ key: string; matchStart: number; valueStart: number }> = [];
  LOOSE_KEY_PATTERN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LOOSE_KEY_PATTERN.exec(trimmed)) !== null) {
    matches.push({ key: m[1]!, matchStart: m.index, valueStart: m.index + m[0].length });
    if (matches.length >= 24) break;
  }
  if (matches.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (let i = 0; i < matches.length; i += 1) {
    const curr = matches[i]!;
    const endBound = i + 1 < matches.length ? matches[i + 1]!.matchStart : trimmed.length - 1;
    let slice = trimmed.slice(curr.valueStart, endBound).trimEnd();
    if (slice.endsWith(',')) slice = slice.slice(0, -1).trimEnd();
    if (slice.endsWith('"')) slice = slice.slice(0, -1);
    out[curr.key] = unescapeLooseJsonString(slice);
  }
  return out;
}

export function parseOrchestrationDirectives(text: string): ParsedOrchestrationDirective[] {
  if (!text || typeof text !== 'string') return [];
  if (!/aod[-:]/i.test(text)) return [];
  const directives: ParsedOrchestrationDirective[] = [];
  const lower = text.toLowerCase();

  let fencePos = 0;
  while (fencePos < text.length && directives.length < MAX_DIRECTIVES_PER_MESSAGE) {
    const openIdx = lower.indexOf('```aod-', fencePos);
    if (openIdx === -1) break;
    let tag: 'aod-dispatch' | 'aod-report' | undefined;
    let afterTag = openIdx + 3;
    if (lower.startsWith('```aod-dispatch', openIdx)) {
      tag = 'aod-dispatch';
      afterTag = openIdx + 15;
    } else if (lower.startsWith('```aod-report', openIdx)) {
      tag = 'aod-report';
      afterTag = openIdx + 13;
    } else {
      fencePos = openIdx + 7;
      continue;
    }
    const nlIdx = text.indexOf('\n', afterTag);
    if (nlIdx === -1) break;
    if (text.slice(afterTag, nlIdx).trim().length > 0) {
      fencePos = nlIdx + 1;
      continue;
    }
    const closeIdx = text.indexOf('```', nlIdx + 1);
    if (closeIdx === -1) break;
    fencePos = closeIdx + 3;
    const body = text.slice(nlIdx + 1, closeIdx).trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (directives.length >= MAX_DIRECTIVES_PER_MESSAGE) break;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const directive = tag === 'aod-dispatch' ? parseDispatchObject(rec) : parseReportObject(rec);
        if (directive) directives.push(directive);
      }
    } catch {
      const loose = parseLooseDirectiveObject(body);
      if (loose && directives.length < MAX_DIRECTIVES_PER_MESSAGE) {
        const directive = tag === 'aod-dispatch' ? parseDispatchObject(loose) : parseReportObject(loose);
        if (directive) directives.push(directive);
      }
    }
  }

  let inlinePos = 0;
  while (inlinePos < text.length && directives.length < MAX_DIRECTIVES_PER_MESSAGE) {
    const openIdx = lower.indexOf('[[aod:', inlinePos);
    if (openIdx === -1) break;
    let kind: 'dispatch' | 'report' | undefined;
    let afterKind = openIdx + 6;
    if (lower.startsWith('[[aod:dispatch', openIdx)) {
      kind = 'dispatch';
      afterKind = openIdx + 14;
    } else if (lower.startsWith('[[aod:report', openIdx)) {
      kind = 'report';
      afterKind = openIdx + 12;
    } else {
      inlinePos = openIdx + 6;
      continue;
    }
    if (afterKind >= text.length || !isWhitespaceCode(text.charCodeAt(afterKind))) {
      inlinePos = afterKind;
      continue;
    }
    const closeIdx = text.indexOf(']]', afterKind);
    if (closeIdx === -1) break;
    inlinePos = closeIdx + 2;
    const attrs = parseInlineAttributes(text.slice(afterKind, closeIdx));
    const directive = kind === 'dispatch' ? parseDispatchObject(attrs) : parseReportObject(attrs);
    if (directive) directives.push(directive);
  }

  return directives;
}

export function resolveOrchestrationTargetMember(
  group: OrchestrationGroup,
  target: string,
): OrchestrationMember | undefined {
  const needle = target.trim();
  if (!needle) return undefined;
  const exact = group.members.find(member => member.enabled && member.sessionId === needle);
  if (exact) return exact;
  const lower = needle.toLowerCase();
  const byLabel = group.members.find(
    member => member.enabled && member.displayLabel?.trim().toLowerCase() === lower,
  );
  if (byLabel) return byLabel;
  const bySpecialty = group.members.filter(
    member => member.enabled && member.specialty?.trim().toLowerCase() === lower,
  );
  if (bySpecialty.length === 1) return bySpecialty[0];
  return undefined;
}

export function buildRoleContextPreamble(
  group: OrchestrationGroup,
  selfMember: OrchestrationMember,
): string {
  const lines: string[] = [
    `[AgentOpsDeck Orchestration · Role Context]`,
    `Group: ${group.name} (${group.id})`,
    `Your Role: ${selfMember.role}${selfMember.displayLabel ? ` · ${selfMember.displayLabel}` : ''}${selfMember.specialty ? ` (${selfMember.specialty})` : ''}`,
    `Policy: dispatch=${group.policy.dispatchMode}, report=${group.policy.reportMode}, maxHops=${group.policy.maxHops}, maxConcurrent=${group.policy.maxConcurrentDispatches}`,
  ];
  if (selfMember.systemGuidance) {
    lines.push(`Role Guidance: ${selfMember.systemGuidance}`);
  }

  const peers = group.members.filter(member => member.enabled && member.sessionId !== selfMember.sessionId);
  if (peers.length > 0) {
    lines.push('', 'Active Peers:');
    for (const peer of peers) {
      const label = peer.displayLabel ? `${peer.displayLabel} ` : '';
      const spec = peer.specialty ? ` [${peer.specialty}]` : '';
      lines.push(`- ${label}(${peer.role}${spec}) — sessionId: ${peer.sessionId}`);
    }
  }

  if (selfMember.role === 'moderator') {
    lines.push(
      '',
      'Dispatch Rules:',
      '- Always delegate project work to the matching peer session listed above using an `aod-dispatch` block; do NOT use local `spawn_agent`, sub-agents, or private taskboard tools as a substitute when an active peer covers that project.',
      '- You may emit multiple `aod-dispatch` blocks in a single reply to dispatch work in parallel; Hub will deliver each task to the target peer session and automatically forward their `aod-report` back to you.',
      '',
      'Dispatch Format:',
      '```aod-dispatch',
      '{"to": "<peer-displayLabel-or-sessionId>", "title": "<short title>", "prompt": "<clear task instructions>", "priority": "normal"}',
      '```',
    );
  } else if (selfMember.role === 'worker' || selfMember.role === 'reviewer') {
    lines.push(
      '',
      'When you finish an assigned task, emit a fenced report block:',
      '```aod-report',
      '{"taskId": "<task-id>", "status": "completed", "summary": "<concise outcome, files changed, or blockers>"}',
      '```',
    );
  } else {
    lines.push('', 'You are an observer in this orchestration group; summarize or monitor without dispatching tasks.');
  }

  return lines.join('\n');
}

const DIRECTIVE_MARKER_RE = /(`{3,}|~{3,})(\s*)aod-(dispatch|report)|\[\[aod:/gi;

/** Neutralize orchestration directive markers in third-party text forwarded into another agent's prompt. */
export function defangOrchestrationDirectives(text: string): string {
  return text.replace(DIRECTIVE_MARKER_RE, (_m, fence?: string, space = '', kind?: string) =>
    fence ? `${fence}${space}aod\u2011${kind}` : '[[aod\u200b:',
  );
}
