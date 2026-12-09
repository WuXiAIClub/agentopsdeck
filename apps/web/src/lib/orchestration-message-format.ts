export interface ParsedOrchestrationReportItem {
  title: string;
  taskId?: string;
  worker?: string;
  status?: string;
  summary?: string;
  error?: string;
}

export interface ParsedOrchestrationDispatchDirective {
  kind: 'dispatch';
  to: string;
  title: string;
  prompt: string;
  priority?: string;
  rawJson: string;
}

export interface ParsedOrchestrationReportDirective {
  kind: 'report';
  taskId?: string;
  status: string;
  summary: string;
  rawJson: string;
}

export type ParsedOrchestrationDirective =
  | ParsedOrchestrationDispatchDirective
  | ParsedOrchestrationReportDirective;

export type OrchestrationEnvelopeKind =
  | 'worker-report'
  | 'task-dispatch'
  | 'role-context';

export interface ParsedOrchestrationEnvelope {
  kind: OrchestrationEnvelopeKind;
  headerTitle: string;
  groupName?: string;
  groupId?: string;
  isBatch?: boolean;
  reports?: ParsedOrchestrationReportItem[];
  taskId?: string;
  from?: string;
  priority?: string;
  hop?: string;
  title?: string;
  assignedRole?: string;
  roleGuidance?: string;
  instructions?: string;
  yourRole?: string;
  policy?: string;
  peers?: string[];
  rawText: string;
}

export interface OrchestrationMessageSegment {
  type: 'markdown' | 'directive';
  text?: string;
  directive?: ParsedOrchestrationDirective;
}

export interface ParsedOrchestrationMessage {
  envelope?: ParsedOrchestrationEnvelope;
  segments: OrchestrationMessageSegment[];
  hasOrchestrationContent: boolean;
}

const ENVELOPE_HEADER_RE = /^\[AgentOpsDeck\s+Orchestration\s*[·\-–—:]\s*([^\]]+)\]\s*$/i;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})\s*(aod-dispatch|aod-report)\s*$/i;
const FOOTER_PROMPT_LINE_RE = /^Review the reported result\(s\) and decide the next step or dispatch follow-up tasks as needed\.?\s*$/;

function parseGroupLine(line: string): { name: string; id?: string } {
  const value = line.replace(/^Group:\s*/i, '').trim();
  const match = value.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
  if (match && match[1]) {
    const id = match[2]?.trim();
    return id ? { name: match[1].trim(), id } : { name: match[1].trim() };
  }
  return { name: value };
}

function parseTaskHeading(line: string): { title: string; taskId?: string } {
  const value = line.replace(/^###\s*Task:\s*/i, '').trim();
  const match = value.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
  if (match && match[1]) {
    const taskId = match[2]?.trim();
    return taskId ? { title: match[1].trim(), taskId } : { title: match[1].trim() };
  }
  return { title: value };
}

function parseWorkerReportEnvelope(lines: string[], headerTitle: string, rawText: string): ParsedOrchestrationEnvelope {
  let groupName: string | undefined;
  let groupId: string | undefined;
  const reports: ParsedOrchestrationReportItem[] = [];
  let current: ParsedOrchestrationReportItem | undefined;
  let currentField: 'summary' | 'error' | undefined;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (FOOTER_PROMPT_LINE_RE.test(trimmed)) continue;

    if (!current && /^Group:\s*/i.test(trimmed)) {
      const parsed = parseGroupLine(trimmed);
      groupName = parsed.name;
      groupId = parsed.id;
      continue;
    }

    if (/^###\s*Task:\s*/i.test(trimmed)) {
      const parsed = parseTaskHeading(trimmed);
      current = { title: parsed.title, ...(parsed.taskId ? { taskId: parsed.taskId } : {}) };
      reports.push(current);
      currentField = undefined;
      continue;
    }

    if (current) {
      if (/^-\s*Worker:\s*/i.test(trimmed)) {
        current.worker = trimmed.replace(/^-\s*Worker:\s*/i, '').trim();
        currentField = undefined;
      } else if (/^-\s*Status:\s*/i.test(trimmed)) {
        current.status = trimmed.replace(/^-\s*Status:\s*/i, '').trim();
        currentField = undefined;
      } else if (/^-\s*Summary:\s*/i.test(trimmed)) {
        current.summary = trimmed.replace(/^-\s*Summary:\s*/i, '').trim();
        currentField = 'summary';
      } else if (/^-\s*Error:\s*/i.test(trimmed)) {
        current.error = trimmed.replace(/^-\s*Error:\s*/i, '').trim();
        currentField = 'error';
      } else if (currentField === 'summary') {
        current.summary = current.summary ? `${current.summary}\n${line}` : line;
      } else if (currentField === 'error') {
        current.error = current.error ? `${current.error}\n${line}` : line;
      }
    }
  }

  return {
    kind: 'worker-report',
    headerTitle,
    isBatch: /Aggregated Worker Report/i.test(headerTitle) || reports.length > 1,
    ...(groupName ? { groupName } : {}),
    ...(groupId ? { groupId } : {}),
    reports,
    rawText,
  };
}

function parseTaskDispatchEnvelope(lines: string[], headerTitle: string, rawText: string): ParsedOrchestrationEnvelope {
  let groupName: string | undefined;
  let groupId: string | undefined;
  let taskId: string | undefined;
  let from: string | undefined;
  let priority: string | undefined;
  let hop: string | undefined;
  let title: string | undefined;
  let assignedRole: string | undefined;
  let roleGuidance: string | undefined;
  const instructionLines: string[] = [];
  let inInstructions = false;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (inInstructions) {
      if (/^When finished, emit a structured report block/i.test(trimmed)) {
        break;
      }
      instructionLines.push(line);
      continue;
    }

    if (!trimmed) continue;
    if (/^Group:\s*/i.test(trimmed)) {
      const parsed = parseGroupLine(trimmed);
      groupName = parsed.name;
      groupId = parsed.id;
    } else if (/^Task ID:\s*/i.test(trimmed)) {
      taskId = trimmed.replace(/^Task ID:\s*/i, '').trim();
    } else if (/^From:\s*/i.test(trimmed)) {
      from = trimmed.replace(/^From:\s*/i, '').trim();
    } else if (/^Priority:\s*/i.test(trimmed)) {
      const val = trimmed.replace(/^Priority:\s*/i, '').trim();
      const parts = val.split('|').map(s => s.trim());
      priority = parts[0];
      const hopPart = parts.find(p => /^Hop:/i.test(p));
      if (hopPart) hop = hopPart.replace(/^Hop:\s*/i, '').trim();
    } else if (/^Title:\s*/i.test(trimmed)) {
      title = trimmed.replace(/^Title:\s*/i, '').trim();
    } else if (/^Assigned Role:\s*/i.test(trimmed)) {
      assignedRole = trimmed.replace(/^Assigned Role:\s*/i, '').trim();
    } else if (/^Role Guidance:\s*/i.test(trimmed)) {
      roleGuidance = trimmed.replace(/^Role Guidance:\s*/i, '').trim();
    } else if (/^Task Instructions:\s*$/i.test(trimmed)) {
      inInstructions = true;
    }
  }

  const instructions = instructionLines.join('\n').trim();
  return {
    kind: 'task-dispatch',
    headerTitle,
    ...(groupName ? { groupName } : {}),
    ...(groupId ? { groupId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(from ? { from } : {}),
    ...(priority ? { priority } : {}),
    ...(hop ? { hop } : {}),
    ...(title ? { title } : {}),
    ...(assignedRole ? { assignedRole } : {}),
    ...(roleGuidance ? { roleGuidance } : {}),
    ...(instructions ? { instructions } : {}),
    rawText,
  };
}

function parseRoleContextEnvelope(lines: string[], headerTitle: string, rawText: string): ParsedOrchestrationEnvelope {
  let groupName: string | undefined;
  let groupId: string | undefined;
  let yourRole: string | undefined;
  let policy: string | undefined;
  let roleGuidance: string | undefined;
  const peers: string[] = [];
  let inPeers = false;

  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) {
      inPeers = false;
      continue;
    }
    if (/^Group:\s*/i.test(trimmed)) {
      const parsed = parseGroupLine(trimmed);
      groupName = parsed.name;
      groupId = parsed.id;
    } else if (/^Your Role:\s*/i.test(trimmed)) {
      yourRole = trimmed.replace(/^Your Role:\s*/i, '').trim();
    } else if (/^Policy:\s*/i.test(trimmed)) {
      policy = trimmed.replace(/^Policy:\s*/i, '').trim();
    } else if (/^Role Guidance:\s*/i.test(trimmed)) {
      roleGuidance = trimmed.replace(/^Role Guidance:\s*/i, '').trim();
    } else if (/^Active Peers:\s*$/i.test(trimmed)) {
      inPeers = true;
    } else if (inPeers && trimmed.startsWith('- ')) {
      peers.push(trimmed.slice(2).trim());
    } else if (/^(Dispatch Rules:|Dispatch Format:|When you finish|You are an observer)/i.test(trimmed)) {
      inPeers = false;
    }
  }

  return {
    kind: 'role-context',
    headerTitle,
    ...(groupName ? { groupName } : {}),
    ...(groupId ? { groupId } : {}),
    ...(yourRole ? { yourRole } : {}),
    ...(policy ? { policy } : {}),
    ...(roleGuidance ? { roleGuidance } : {}),
    ...(peers.length > 0 ? { peers } : {}),
    rawText,
  };
}

function parseDirectiveBlock(
  tag: 'aod-dispatch' | 'aod-report',
  body: string,
): ParsedOrchestrationDirective | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (tag === 'aod-dispatch') {
      const to = typeof parsed.to === 'string' ? parsed.to.trim() : '';
      const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
      const prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : '';
      const priority = typeof parsed.priority === 'string' ? parsed.priority.trim() : undefined;
      if (!to && !title && !prompt) return undefined;
      return {
        kind: 'dispatch',
        to: to || 'Worker',
        title: title || 'Task dispatch',
        prompt,
        ...(priority ? { priority } : {}),
        rawJson: trimmed,
      };
    }
    const status = typeof parsed.status === 'string' ? parsed.status.trim() : 'completed';
    const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
    const taskId = typeof parsed.taskId === 'string' ? parsed.taskId.trim() : undefined;
    if (!summary && !taskId) return undefined;
    return {
      kind: 'report',
      ...(taskId ? { taskId } : {}),
      status,
      summary,
      rawJson: trimmed,
    };
  } catch {
    return undefined;
  }
}

const QUICK_MARKUP_RE = /\[AgentOpsDeck\s+Orchestration\b|(?:`{3,}|~{3,})\s*aod-(?:dispatch|report)\b/i;

export function hasOrchestrationMarkup(text: string): boolean {
  if (!text) return false;
  return QUICK_MARKUP_RE.test(text);
}

export function parseOrchestrationMessage(text: string): ParsedOrchestrationMessage {
  if (!hasOrchestrationMarkup(text)) {
    return { segments: [{ type: 'markdown', text }], hasOrchestrationContent: false };
  }

  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const firstNonEmptyIdx = lines.findIndex(line => line.trim().length > 0);
  const firstLine = firstNonEmptyIdx >= 0 ? lines[firstNonEmptyIdx]!.trim() : '';
  const headerMatch = firstLine.match(ENVELOPE_HEADER_RE);

  if (headerMatch) {
    const headerTitle = headerMatch[1]!.trim();
    const relevantLines = lines.slice(firstNonEmptyIdx);
    if (/Worker Report/i.test(headerTitle)) {
      const footerIdx = relevantLines.findIndex(line => FOOTER_PROMPT_LINE_RE.test(line.trim()));
      if (footerIdx >= 0 && footerIdx < relevantLines.length - 1) {
        const trailingText = relevantLines.slice(footerIdx + 1).join('\n').trim();
        if (trailingText) {
          const envelopeLines = relevantLines.slice(0, footerIdx + 1);
          const envelope = parseWorkerReportEnvelope(envelopeLines, headerTitle, envelopeLines.join('\n'));
          const trailingParsed = parseInlineDirectives(trailingText);
          return {
            envelope,
            segments: trailingParsed.segments,
            hasOrchestrationContent: true,
          };
        }
      }
      return {
        envelope: parseWorkerReportEnvelope(relevantLines, headerTitle, normalized),
        segments: [],
        hasOrchestrationContent: true,
      };
    }
    if (/Task Dispatch/i.test(headerTitle)) {
      return {
        envelope: parseTaskDispatchEnvelope(relevantLines, headerTitle, normalized),
        segments: [],
        hasOrchestrationContent: true,
      };
    }
    if (/Role Context/i.test(headerTitle)) {
      return {
        envelope: parseRoleContextEnvelope(relevantLines, headerTitle, normalized),
        segments: [],
        hasOrchestrationContent: true,
      };
    }
  }

  return parseInlineDirectives(normalized);
}

function parseInlineDirectives(text: string): ParsedOrchestrationMessage {
  const lines = text.split('\n');
  const segments: OrchestrationMessageSegment[] = [];
  let markdownBuffer: string[] = [];
  let foundDirective = false;

  const flushMarkdown = () => {
    const joined = markdownBuffer.join('\n').trim();
    if (joined) {
      segments.push({ type: 'markdown', text: joined });
    }
    markdownBuffer = [];
  };

  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    const openMatch = trimmed.match(FENCE_OPEN_RE);
    if (openMatch) {
      const fenceMarker = openMatch[1]!;
      const fenceChar = fenceMarker[0]!;
      const fenceLen = fenceMarker.length;
      const tag = openMatch[2]!.toLowerCase() as 'aod-dispatch' | 'aod-report';
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const candidate = lines[j]!.trim();
        if (candidate.length >= fenceLen && [...candidate].every(ch => ch === fenceChar)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i) {
        const body = lines.slice(i + 1, closeIdx).join('\n');
        const directive = parseDirectiveBlock(tag, body);
        if (directive) {
          flushMarkdown();
          segments.push({ type: 'directive', directive });
          foundDirective = true;
          i = closeIdx + 1;
          continue;
        }
      }
    }
    markdownBuffer.push(lines[i]!);
    i++;
  }

  flushMarkdown();
  return {
    segments,
    hasOrchestrationContent: foundDirective,
  };
}
