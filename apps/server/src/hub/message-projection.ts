import type { ChatMessage } from '@agentopsdeck/shared';
import { ConnectorClientError } from './connector-client.js';
import { mediaResourceId } from '../messages/media-resource.js';
import { artifactCandidateMedia, sourceReferenceMedia } from '../messages/source-preview.js';

/** An upstream URL is only an address; the download endpoint proves membership. */
export function projectMessageMedia(
  message: ChatMessage,
  remoteSessionKey: string,
  sessionPath: string,
  options: { includeArtifactCandidates?: boolean } = {},
) {
  if (!message || message.sessionKey !== remoteSessionKey || typeof message.id !== 'string' || !message.id.length
    || message.id.length > 4096 || ['.', '..'].includes(message.id)) throw new ConnectorClientError(502, 'Invalid message identity');
  const base = `${sessionPath}/messages/${encodeURIComponent(message.id)}/media`;
  const media = [
    ...(message.media ?? []),
    ...sourceReferenceMedia(message),
    ...(options.includeArtifactCandidates === false ? [] : artifactCandidateMedia(message)),
  ];
  return media.length ? media.map(item => ({ ...item,
    // Preserve external links, without fetching them or forwarding credentials.
    url: /^https?:\/\//i.test(item.url) ? item.url : `${base}/${mediaResourceId(item.url)}`,
  })) : undefined;
}

const ARTIFACT_LINK_IN_TEXT = /(?:https?:\/\/[A-Za-z0-9.-]+(?::\d+)?)?(\/api\/artifacts\/([a-f0-9]{24,64}))(?![A-Za-z0-9_/-])/gi;
const WRAPPED_MEDIA_RESOURCE = /\/media\/([a-f0-9]{64})$/;

/** Rewrite agent-written `/api/artifacts/<id>` or `https://<host>/api/artifacts/<id>`
 * links in assistant/tool message text to the exact Hub session-media proxy URL
 * when any message in the wrapped page already owns that artifact resource. */
export function rewriteWrappedSessionArtifactLinks<T extends ChatMessage>(messages: readonly T[]): T[] {
  const resourceUrlByResourceId = new Map<string, string>();
  for (const message of messages) {
    for (const item of message.media ?? []) {
      const match = WRAPPED_MEDIA_RESOURCE.exec(item.url);
      if (match?.[1]) resourceUrlByResourceId.set(match[1], item.url);
    }
  }
  if (!resourceUrlByResourceId.size) return [...messages];
  return messages.map(message => {
    if ((message.role !== 'assistant' && message.role !== 'tool')
      || typeof message.text !== 'string' || !message.text.toLowerCase().includes('/api/artifacts/')) {
      return message;
    }
    let changed = false;
    const nextText = message.text.replace(ARTIFACT_LINK_IN_TEXT, (fullMatch, _artifactPath: string, artifactId: string) => {
      const target = resourceUrlByResourceId.get(mediaResourceId(`/api/artifacts/${artifactId.toLowerCase()}`));
      if (!target) return fullMatch;
      changed = true;
      return target;
    });
    return changed ? { ...message, text: nextText } : message;
  });
}
