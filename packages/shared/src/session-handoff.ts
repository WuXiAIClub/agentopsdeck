import { MAX_MESSAGE_CHARS, normalizeSourceFiles, type ChatMessage, type SessionSummary } from './index.js';

export const HANDOFF_CONTEXT_TIERS = {
  compact: 24_000,
  detailed: 60_000,
  full: 95_000,
} as const;

export type HandoffContextTier = keyof typeof HANDOFF_CONTEXT_TIERS;

export function resolveHandoffBudget(tier: HandoffContextTier, maxMessageChars = MAX_MESSAGE_CHARS): number {
  const safeMax = Number.isFinite(maxMessageChars) && maxMessageChars > 0
    ? Math.min(maxMessageChars, MAX_MESSAGE_CHARS)
    : MAX_MESSAGE_CHARS;
  return Math.max(2_000, Math.min(HANDOFF_CONTEXT_TIERS[tier], safeMax - 800));
}

export type HandoffMediaRef = {
  url: string;
  name: string;
  mimeType: string;
  type: 'image' | 'file';
  messageId: string;
};

const SDK_MEDIA_TEXT_TYPES = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/yaml',
  'application/xml',
]);
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function isHandoffRuntimeSdk(agentId: string): boolean {
  return agentId === 'claude-code' || agentId === 'ghcp' || agentId === 'antigravity';
}

export function extractRecentHandoffMedia(
  messages: readonly ChatMessage[],
  targetAgentId: string,
  maxItems = 6,
): HandoffMediaRef[] {
  if (targetAgentId === 'hermes' || targetAgentId === 'openclaw' || maxItems <= 0) return [];
  const allowText = isHandoffRuntimeSdk(targetAgentId);
  const picked: HandoffMediaRef[] = [];
  const seen = new Set<string>();
  const start = Math.max(0, messages.length - 18);
  for (let i = messages.length - 1; i >= start && picked.length < maxItems; i--) {
    const msg = messages[i];
    if (!msg || !Array.isArray(msg.media) || msg.status === 'failed') continue;
    for (let j = msg.media.length - 1; j >= 0 && picked.length < maxItems; j--) {
      const item = msg.media[j];
      if (!item?.url || seen.has(item.url)) continue;
      if (item.url.includes('/source-preview')) continue;
      const mime = (item.mimeType ?? '').toLowerCase().trim();
      const isImage = item.type === 'image' || IMAGE_MEDIA_TYPES.has(mime);
      const isSupportedText = allowText && SDK_MEDIA_TEXT_TYPES.has(mime);
      if (!isImage && !isSupportedText) continue;
      if (isImage && mime && !IMAGE_MEDIA_TYPES.has(mime)) continue;
      seen.add(item.url);
      picked.push({
        url: item.url,
        name: item.name?.trim() || (isImage ? `image-${picked.length + 1}.png` : `file-${picked.length + 1}.txt`),
        mimeType: mime || (isImage ? 'image/png' : 'text/plain'),
        type: isImage ? 'image' : 'file',
        messageId: msg.id,
      });
    }
  }
  return picked.reverse();
}

export function summarizeHandoffToolLine(msg: ChatMessage): string | undefined {
  const name = msg.toolName?.trim() || 'tool';
  const files = msg.sourceFiles ? normalizeSourceFiles(msg.sourceFiles).map(f => f.path).slice(0, 3) : [];
  const status = msg.status === 'failed' ? ' [FAILED]' : '';
  const raw = (msg.text ?? '').replace(/\s+/g, ' ').trim();
  const excerpt = raw ? raw.slice(0, 140) : '';
  const parts = [`- \`${name}\`${status}`];
  if (files.length) parts.push(`(${files.join(', ')})`);
  if (excerpt) parts.push(`— ${excerpt}${raw.length > 140 ? '…' : ''}`);
  return parts.join(' ');
}

export function collectHandoffSourceFiles(messages: readonly ChatMessage[], limit = 60): string[] {
  const seen = new Set<string>();
  for (let i = messages.length - 1; i >= 0 && seen.size < limit; i--) {
    const msg = messages[i];
    if (!msg?.sourceFiles) continue;
    for (const file of normalizeSourceFiles(msg.sourceFiles)) {
      if (file.path && !seen.has(file.path)) {
        seen.add(file.path);
        if (seen.size >= limit) break;
      }
    }
  }
  return [...seen].reverse();
}

/**
 * Pure Canonical Transcript IR serializer used for overflow `handoff-history.md`
 * attachments and Session Notebook cold archives across all 5x5 agent pairs.
 */
export function buildCanonicalTranscriptMarkdown(
  sourceSession: Pick<SessionSummary, 'sessionKey' | 'title' | 'agentId' | 'source' | 'model'> & { cwd?: string | undefined },
  messages: readonly ChatMessage[],
  options: { maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? 96_000;
  const header = [
    `# Handoff Transcript Archive`,
    `- Source session: ${sourceSession.title?.trim() || sourceSession.sessionKey} (\`${sourceSession.sessionKey}\`)`,
    `- Source runtime: \`${sourceSession.source || sourceSession.agentId || 'unknown'}\``,
    ...(sourceSession.model ? [`- Source model: \`${sourceSession.model}\``] : []),
    ...(sourceSession.cwd ? [`- Working directory: \`${sourceSession.cwd}\``] : []),
    `- Messages captured: ${messages.length}`,
    '',
    '---',
    '',
  ].join('\n');

  const blocks: string[] = [];
  for (const msg of messages) {
    if (!msg || msg.status === 'failed') continue;
    if (msg.role === 'tool') {
      const toolLine = summarizeHandoffToolLine(msg);
      if (toolLine) blocks.push(toolLine);
      continue;
    }
    const text = (msg.text ?? '').replace(/\r\n/g, '\n').trim();
    if (!text || text === '/stop' || text === '/compact') continue;
    const roleLabel = msg.role === 'user' ? 'User' : 'Assistant';
    const mediaNote = Array.isArray(msg.media) && msg.media.length
      ? `\n_[Attachments: ${msg.media.map(m => m.name || m.type).join(', ')}]_`
      : '';
    blocks.push(`### ${roleLabel}\n${text}${mediaNote}\n`);
  }

  // Keep the earliest objective + the most recent blocks that fit in maxChars.
  const full = `${header}${blocks.join('\n')}`.trim();
  if (full.length <= maxChars) return full;

  const anchor = blocks[0] ?? '';
  const marker = '\n\n> … [earlier middle transcript omitted to fit archive limit] …\n\n';
  const reserve = header.length + anchor.length + marker.length;
  const remaining = Math.max(500, maxChars - reserve);
  const tail: string[] = [];
  let used = 0;
  for (let i = blocks.length - 1; i >= 1; i--) {
    const block = blocks[i]!;
    if (used + block.length + 1 > remaining) {
      if (tail.length === 0) {
        tail.push(block.slice(Math.max(0, block.length - remaining)));
      }
      break;
    }
    tail.unshift(block);
    used += block.length + 1;
  }
  return `${header}${anchor}${marker}${tail.join('\n')}`.slice(0, maxChars).trim();
}
