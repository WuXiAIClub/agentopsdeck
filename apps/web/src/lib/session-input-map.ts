export type InputMapMessageLike = {
  id: string;
  role: string;
  text: string;
  createdAt: number;
  status?: string | undefined;
  media?: ReadonlyArray<{ type?: string; name?: string }> | undefined;
  parentToolUseId?: string | undefined;
};

export type SessionInputMapItem = {
  id: string;
  index: number;
  preview: string;
  createdAt: number;
  mediaCount: number;
  status?: string | undefined;
};

const MAX_PREVIEW_CHARS = 180;

function collapsePreview(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length <= MAX_PREVIEW_CHARS
    ? normalized
    : `${normalized.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
}

export function extractUserInputMapItems(
  messages: readonly InputMapMessageLike[],
  attachmentFallbackLabel = 'Attachment',
): SessionInputMapItem[] {
  const items: SessionInputMapItem[] = [];
  for (const message of messages) {
    if (message.role !== 'user' || message.parentToolUseId) continue;
    const preview = collapsePreview(message.text);
    const mediaCount = message.media?.length ?? 0;
    if (!preview && mediaCount === 0) continue;
    items.push({
      id: message.id,
      index: items.length + 1,
      preview: preview || `[${attachmentFallbackLabel}${mediaCount > 1 ? ` ×${mediaCount}` : ''}]`,
      createdAt: message.createdAt,
      mediaCount,
      ...(message.status ? { status: message.status } : {}),
    });
  }
  return items;
}
