import { copySharedMessageInput, SHARED_ATTACHMENT_MAX_BYTES, SHARED_ATTACHMENTS_MAX_BYTES, type SendMessageUpload } from '@agentopsdeck/shared';
import { compressImageUpload, isCompressibleImageMime } from './image-upload-compress.js';

export const SHARED_IMAGE_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp';
const SHARED_IMAGE_RAW_DECODE_MAX_BYTES = 48 * 1024 * 1024;

export async function readSharedImages(files: File[], signal: AbortSignal): Promise<SendMessageUpload[]> {
  const allowedTypes = SHARED_IMAGE_ACCEPT.split(',');
  if (!files.length || files.length > 8 || files.some(file => {
    if (!allowedTypes.includes(file.type) || file.size < 1) return true;
    const rawLimit = isCompressibleImageMime(file.type)
      ? Math.max(SHARED_ATTACHMENT_MAX_BYTES, SHARED_IMAGE_RAW_DECODE_MAX_BYTES)
      : SHARED_ATTACHMENT_MAX_BYTES;
    return file.size > rawLimit;
  })) throw Error('Invalid shared image selection');
  const media: SendMessageUpload[] = [];
  let totalPreparedBytes = 0;
  // Serial physical reads bound peak decoded memory, and abort ownership is
  // retained until each FileReader settles. No persistence or network upload.
  for (const file of files) {
    signal.throwIfAborted();
    if (isCompressibleImageMime(file.type)) {
      const prepared = await compressImageUpload(file, file.name, file.type);
      signal.throwIfAborted();
      if (prepared.size > SHARED_ATTACHMENT_MAX_BYTES) throw Error('Invalid shared image selection');
      totalPreparedBytes += prepared.size;
      if (totalPreparedBytes > SHARED_ATTACHMENTS_MAX_BYTES) throw Error('Invalid shared image selection');
      media.push({ type: 'image', name: prepared.name, mimeType: prepared.mimeType, size: prepared.size, dataUrl: prepared.dataUrl });
      continue;
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      const clean = () => { signal.removeEventListener('abort', abort); reader.onload = reader.onerror = reader.onabort = null; };
      const abort = () => reader.abort();
      reader.onload = () => { const value = reader.result; clean(); typeof value === 'string' ? resolve(value) : reject(Error('Image read unavailable')); };
      reader.onerror = () => { clean(); reject(Error('Image read unavailable')); };
      reader.onabort = () => { clean(); reject(Error('Image read cancelled')); };
      signal.addEventListener('abort', abort, { once: true });
      try { reader.readAsDataURL(file); } catch (error) { clean(); reject(error); }
    });
    signal.throwIfAborted();
    totalPreparedBytes += file.size;
    if (totalPreparedBytes > SHARED_ATTACHMENTS_MAX_BYTES) throw Error('Invalid shared image selection');
    media.push({ type: 'image', name: file.name, mimeType: file.type, size: file.size, dataUrl });
  }
  return copySharedMessageInput({ message: '', media }).media!;
}
