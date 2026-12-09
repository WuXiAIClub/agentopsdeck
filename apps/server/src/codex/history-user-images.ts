import path from 'node:path';
import type { ChatMessage } from '@agentopsdeck/shared';
import { inboundMediaReadDirectory } from '../messages/send-message.js';
import { mimeTypeFor } from '../utils/mime.js';

type Media = NonNullable<ChatMessage['media']>;
const nativeSlots = new WeakMap<Media, (Media[number] | undefined)[]>();

export function historicalUserImages(content: unknown): Media {
  const slots: (Media[number] | undefined)[] = [];
  for (const input of Array.isArray(content) ? content : []) {
    if (input?.type !== 'localImage' && input?.type !== 'image') continue;
    let media: Media[number] | undefined;
    if (input.type === 'localImage' && typeof input.path === 'string' && input.path.trim()) {
      const resolvedPath = path.resolve(input.path.trim());
      const storedName = path.basename(resolvedPath);
      if (path.dirname(resolvedPath) === inboundMediaReadDirectory(storedName)) {
        media = { type: 'image', url: `/api/media/inbound/${encodeURIComponent(storedName)}`,
          name: storedName.match(/^agentopsdeck-\d+-[A-Za-z0-9_-]{8}-(.+)$/)?.[1] ?? storedName,
          mimeType: mimeTypeFor(storedName) };
      }
    }
    slots.push(media);
  }
  const visible = slots.filter((media): media is Media[number] => media !== undefined);
  nativeSlots.set(visible, slots);
  return visible;
}

export function historicalUserImageSlots(media: Media | undefined): readonly (Media[number] | undefined)[] {
  return media ? nativeSlots.get(media) ?? media : [];
}
