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

function parseInlineAttributes(attrText: string): Record<string, string> {
  const result: Record<string, string> = {};
  const regex = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(attrText)) !== null) {
    const key = match[1]!;
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    result[key] = value;
  }
  return result;
}

/**
 * Parses universal AgentOpsDeck orchestration directives from any agent's text output
 * (Codex, Antigravity, Claude Code, Copilot, etc.).
 */
export function parseOrchestrationDirectives(text: string): ParsedOrchestrationDirective[] {
  if (!text || typeof text !== 'string') return [];
  const directives: ParsedOrchestrationDirective[] = [];

  const fenceRegex = /```(aod-dispatch|aod-report)\s*\n([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(text)) !== null && directives.length < MAX_DIRECTIVES_PER_MESSAGE) {
    const tag = fenceMatch[1]!.toLowerCase();
    const body = fenceMatch[2]!.trim();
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
      /* Malformed JSON blocks are ignored safely without failing the turn. */
    }
  }

  const inlineRegex = /\[\[aod:(dispatch|report)\s+([^\]]+)\]\]/gi;
  let inlineMatch: RegExpExecArray | null;
  while ((inlineMatch = inlineRegex.exec(text)) !== null && directives.length < MAX_DIRECTIVES_PER_MESSAGE) {
    const kind = inlineMatch[1]!.toLowerCase();
    const attrs = parseInlineAttributes(inlineMatch[2]!);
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
      'To dispatch a task to a worker or reviewer, emit a fenced block:',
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
