/**
 * Bounded JSON request body reader (SEC-09).
 * Prevents unbounded `req.json()` reads from exhausting Hub memory on member-accessible routes.
 */

export const DEFAULT_MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB

export class JsonBodyTooLargeError extends Error {
  readonly status = 413;
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`JSON request body exceeds limit of ${maxBytes} bytes`);
    this.name = 'JsonBodyTooLargeError';
    this.maxBytes = maxBytes;
  }
}

export async function readBoundedJson<T = unknown>(
  request: Request,
  maxBytes: number = DEFAULT_MAX_JSON_BODY_BYTES,
): Promise<T> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new JsonBodyTooLargeError(maxBytes);
    }
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new JsonBodyTooLargeError(maxBytes);
  }
  const text = new TextDecoder().decode(buffer);
  return JSON.parse(text) as T;
}
