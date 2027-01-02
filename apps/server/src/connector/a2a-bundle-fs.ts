import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export const A2A_BUNDLE_MAX_BYTES = 64 * 1024 * 1024;
export const A2A_BUNDLE_MAX_FILES = 2_000;
export const A2A_BUNDLE_DEFAULT_IGNORED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.aod-a2a',
  '.aod-a2a-staging',
  '.claude',
]);

const BUNDLE_MAGIC = Buffer.from('AODBNDL1', 'ascii');
const BUNDLE_HEADER_OVERHEAD_BYTES = 4 * 1024 * 1024;
const MAX_RELATIVE_PATH_LENGTH = 1024;
const MAX_ENTRY_HEADER_BYTES = 16 * 1024;

export type BundleEntryHeader = {
  relativePosix: string;
  size: number;
  sha256: string;
};

export type BundleLandingMode = 'staging' | 'slot_overlay';

export type BundleExportResult = {
  archive: Buffer;
  bundleSha256: string;
  fileCount: number;
  totalBytes: number;
  entries: BundleEntryHeader[];
};

export type BundleImportResult = {
  landing: BundleLandingMode;
  landingRoot: string;
  bundleSha256: string;
  fileCount: number;
  totalBytes: number;
  files: Array<{
    relativePosix: string;
    hostPath: string;
    size: number;
    sha256: string;
  }>;
};

export class A2ABundleError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413;

  constructor(code: string, status: 400 | 403 | 404 | 409 | 413, message?: string) {
    super(message ?? code);
    this.name = 'A2ABundleError';
    this.code = code;
    this.status = status;
  }
}

function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function validateRelativeBundlePath(
  relativePosix: string,
  ignoredSegments: ReadonlySet<string>,
): string[] {
  if (
    typeof relativePosix !== 'string' ||
    relativePosix.length === 0 ||
    relativePosix.length > MAX_RELATIVE_PATH_LENGTH ||
    /[\x00-\x1f\x7f\\]/.test(relativePosix) ||
    relativePosix.startsWith('/') ||
    relativePosix.endsWith('/')
  ) {
    throw new A2ABundleError('invalid_bundle_path', 400, `Invalid bundle path: ${String(relativePosix)}`);
  }

  const segments = relativePosix.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new A2ABundleError('invalid_bundle_path', 400, `Invalid bundle path segment in: ${relativePosix}`);
    }
    if (ignoredSegments.has(segment.toLowerCase())) {
      throw new A2ABundleError('protected_bundle_path', 403, `Protected bundle path segment: ${segment}`);
    }
  }
  return segments;
}

function assertWithinBase(canonicalBase: string, candidate: string): void {
  const prefix = canonicalBase.endsWith(path.sep) ? canonicalBase : canonicalBase + path.sep;
  if (!candidate.startsWith(prefix)) {
    throw new A2ABundleError('invalid_bundle_path', 400, 'Bundle target escapes base root');
  }
}

async function ensureSafeDirectory(
  canonicalBase: string,
  segments: readonly string[],
): Promise<string> {
  let cursor = canonicalBase;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    assertWithinBase(canonicalBase, cursor);
    try {
      await mkdir(cursor, { recursive: false, mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
    }
    const stat = await lstat(cursor);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new A2ABundleError('symlink_rejected', 403, `Unsafe directory component: ${segment}`);
    }
  }
  return cursor;
}

function sanitizeBundleId(raw: string | undefined): string {
  if (!raw) {
    return `bundle-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.length > 128) {
    throw new A2ABundleError('invalid_bundle_id', 400, `Invalid bundle id: ${raw}`);
  }
  return cleaned;
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

export async function verifySafeBundleTarget(
  baseRoot: string,
  relativePosix: string,
  options?: {
    rejectExistingDirty?: boolean;
    ignoredSegments?: ReadonlySet<string>;
  },
): Promise<string> {
  const ignoredSegments = options?.ignoredSegments ?? A2A_BUNDLE_DEFAULT_IGNORED_SEGMENTS;
  const segments = validateRelativeBundlePath(relativePosix, ignoredSegments);
  const canonicalBase = await realpath(baseRoot);

  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1]!;
  const parentDir = await ensureSafeDirectory(canonicalBase, parentSegments);

  const finalTarget = path.join(parentDir, fileName);
  assertWithinBase(canonicalBase, finalTarget);

  try {
    const existing = await lstat(finalTarget);
    if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) {
      throw new A2ABundleError('unsafe_existing_target', 403, `Unsafe existing target: ${relativePosix}`);
    }
    if (options?.rejectExistingDirty) {
      throw new A2ABundleError('slot_overlay_conflict', 409, `Existing file conflict at: ${relativePosix}`);
    }
  } catch (error) {
    if (error instanceof A2ABundleError) throw error;
    if (!isErrnoCode(error, 'ENOENT')) throw error;
  }

  return finalTarget;
}

export async function writeVerifiedBundleFile(
  targetPath: string,
  chunks: AsyncIterable<Uint8Array>,
  expected: BundleEntryHeader,
  budget: { remainingBytes: number; remainingFiles: number },
): Promise<void> {
  budget.remainingFiles -= 1;
  if (budget.remainingFiles < 0) {
    throw new A2ABundleError('bundle_file_limit_exceeded', 413, 'Bundle file count limit exceeded');
  }
  if (
    !Number.isInteger(expected.size) ||
    expected.size < 0 ||
    expected.size > budget.remainingBytes
  ) {
    throw new A2ABundleError('bundle_byte_limit_exceeded', 413, 'Bundle byte limit exceeded');
  }

  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (fsConstants.O_NOFOLLOW ?? 0);

  const handle = await open(targetPath, openFlags, 0o600);
  const hash = createHash('sha256');
  let written = 0;

  try {
    for await (const chunk of chunks) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      written += buf.length;
      budget.remainingBytes -= buf.length;
      if (written > expected.size || budget.remainingBytes < 0) {
        throw new A2ABundleError('bundle_byte_limit_exceeded', 413, 'Bundle entry exceeded expected size or budget');
      }
      if (buf.length > 0) {
        hash.update(buf);
        let offset = 0;
        while (offset < buf.length) {
          const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
          if (bytesWritten <= 0) {
            throw new Error('Short write while writing bundle file');
          }
          offset += bytesWritten;
        }
      }
    }

    const digest = hash.digest('hex');
    if (written !== expected.size || digest !== expected.sha256) {
      throw new A2ABundleError(
        'bundle_integrity_mismatch',
        400,
        `Integrity mismatch for ${expected.relativePosix}`,
      );
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(targetPath).catch(() => undefined);
    throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readRegularFileNoFollow(filePath: string, maxRemaining: number): Promise<Buffer> {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(filePath, openFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new A2ABundleError('symlink_rejected', 403, `Unsafe file: ${filePath}`);
    }
    if (stat.size > maxRemaining) {
      throw new A2ABundleError('bundle_byte_limit_exceeded', 413, 'Bundle byte limit exceeded');
    }
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buffer, offset, stat.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return offset === stat.size ? buffer : buffer.subarray(0, offset);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function exportBundleArchive(
  slotRoot: string,
  relativePaths: readonly string[],
  options?: { maxBytes?: number; maxFiles?: number },
): Promise<BundleExportResult> {
  if (!Array.isArray(relativePaths) || relativePaths.length === 0) {
    throw new A2ABundleError('empty_bundle_request', 400, 'relativePaths must be a non-empty array');
  }

  const maxBytes = options?.maxBytes ?? A2A_BUNDLE_MAX_BYTES;
  const maxFiles = options?.maxFiles ?? A2A_BUNDLE_MAX_FILES;
  const canonicalRoot = await realpath(slotRoot);

  const collected = new Map<string, { header: BundleEntryHeader; content: Buffer }>();
  let totalBytes = 0;

  const collectFile = async (relPosix: string, fullPath: string): Promise<void> => {
    if (collected.has(relPosix)) return;
    if (collected.size >= maxFiles) {
      throw new A2ABundleError('bundle_file_limit_exceeded', 413, 'Bundle file count limit exceeded');
    }
    const remaining = maxBytes - totalBytes;
    const content = await readRegularFileNoFollow(fullPath, remaining);
    totalBytes += content.length;
    if (totalBytes > maxBytes) {
      throw new A2ABundleError('bundle_byte_limit_exceeded', 413, 'Bundle byte limit exceeded');
    }
    collected.set(relPosix, {
      header: {
        relativePosix: relPosix,
        size: content.length,
        sha256: sha256Hex(content),
      },
      content,
    });
  };

  const walk = async (relPosix: string, fullPath: string, isRootRequest: boolean): Promise<void> => {
    let stat;
    try {
      stat = await lstat(fullPath);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) {
        throw new A2ABundleError('bundle_path_not_found', 404, `Bundle path not found: ${relPosix}`);
      }
      throw error;
    }

    if (stat.isSymbolicLink()) {
      if (isRootRequest) {
        throw new A2ABundleError('symlink_rejected', 403, `Symlink rejected: ${relPosix}`);
      }
      return;
    }

    assertWithinBase(canonicalRoot, fullPath);

    if (stat.isFile()) {
      if (stat.nlink !== 1) {
        if (isRootRequest) {
          throw new A2ABundleError('unsafe_existing_target', 403, `Hardlinked file rejected: ${relPosix}`);
        }
        return;
      }
      await collectFile(relPosix, fullPath);
      return;
    }

    if (stat.isDirectory()) {
      const dirents = await readdir(fullPath, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const dirent of dirents) {
        if (A2A_BUNDLE_DEFAULT_IGNORED_SEGMENTS.has(dirent.name.toLowerCase())) {
          continue;
        }
        if (dirent.isSymbolicLink()) {
          continue;
        }
        const childRel = `${relPosix}/${dirent.name}`;
        const childFull = path.join(fullPath, dirent.name);
        await walk(childRel, childFull, false);
      }
      return;
    }

    if (isRootRequest) {
      throw new A2ABundleError('unsafe_existing_target', 403, `Unsupported file type: ${relPosix}`);
    }
  };

  for (const requested of relativePaths) {
    const segments = validateRelativeBundlePath(requested, A2A_BUNDLE_DEFAULT_IGNORED_SEGMENTS);
    const fullPath = path.join(canonicalRoot, ...segments);
    assertWithinBase(canonicalRoot, fullPath);
    await walk(requested, fullPath, true);
  }

  const frames: Buffer[] = [BUNDLE_MAGIC];
  const entries: BundleEntryHeader[] = [];

  for (const { header, content } of collected.values()) {
    const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeUInt32BE(headerJson.length, 0);
    frames.push(lenBuf, headerJson, content);
    entries.push(header);
  }

  const sentinel = Buffer.alloc(4);
  sentinel.writeUInt32BE(0, 0);
  frames.push(sentinel);

  const rawStream = Buffer.concat(frames);
  const archive = gzipSync(rawStream);
  const bundleSha256 = sha256Hex(archive);

  return {
    archive,
    bundleSha256,
    fileCount: entries.length,
    totalBytes,
    entries,
  };
}

async function* singleBufferChunk(buf: Buffer): AsyncIterable<Uint8Array> {
  if (buf.length > 0) {
    yield buf;
  }
}

export async function importBundleArchive(
  archiveBytes: Buffer | Uint8Array,
  targetBaseRoot: string,
  options?: {
    landing?: BundleLandingMode;
    stagingRoot?: string;
    bundleId?: string;
    expectedBundleSha256?: string;
    rejectExistingDirty?: boolean;
    maxBytes?: number;
    maxFiles?: number;
  },
): Promise<BundleImportResult> {
  const maxBytes = options?.maxBytes ?? A2A_BUNDLE_MAX_BYTES;
  const maxFiles = options?.maxFiles ?? A2A_BUNDLE_MAX_FILES;
  const archiveBuf = Buffer.isBuffer(archiveBytes)
    ? archiveBytes
    : Buffer.from(archiveBytes.buffer, archiveBytes.byteOffset, archiveBytes.byteLength);

  if (archiveBuf.length > maxBytes) {
    throw new A2ABundleError('bundle_byte_limit_exceeded', 413, 'Compressed bundle exceeds byte limit');
  }

  const bundleSha256 = sha256Hex(archiveBuf);
  if (options?.expectedBundleSha256 && bundleSha256 !== options.expectedBundleSha256) {
    throw new A2ABundleError('bundle_sha256_mismatch', 400, 'Bundle SHA-256 mismatch');
  }

  const canonicalTargetBase = await realpath(targetBaseRoot);
  const landing: BundleLandingMode = options?.landing ?? 'staging';
  let landingRoot: string;

  if (landing === 'staging') {
    const safeBundleId = sanitizeBundleId(options?.bundleId);
    const baseStagingParent = options?.stagingRoot
      ? path.resolve(options.stagingRoot)
      : path.join(canonicalTargetBase, '.aod-a2a-staging');

    // Ensure staging parent exists and is not a symlink
    try {
      await mkdir(baseStagingParent, { recursive: true, mode: 0o700 });
    } catch (error) {
      if (!isErrnoCode(error, 'EEXIST')) throw error;
    }
    const stagingStat = await lstat(baseStagingParent);
    if (stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) {
      throw new A2ABundleError('symlink_rejected', 403, 'Staging root is unsafe');
    }
    const canonicalStagingParent = await realpath(baseStagingParent);
    landingRoot = await ensureSafeDirectory(canonicalStagingParent, [safeBundleId]);
  } else {
    landingRoot = canonicalTargetBase;
  }

  let rawStream: Buffer;
  try {
    rawStream = gunzipSync(archiveBuf, {
      maxOutputLength: maxBytes + BUNDLE_HEADER_OVERHEAD_BYTES,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new A2ABundleError('bundle_byte_limit_exceeded', 413, 'Decompressed bundle exceeds limit');
    }
    throw new A2ABundleError('invalid_bundle_archive', 400, 'Failed to decompress bundle archive');
  }

  if (rawStream.length < BUNDLE_MAGIC.length + 4 || !rawStream.subarray(0, BUNDLE_MAGIC.length).equals(BUNDLE_MAGIC)) {
    throw new A2ABundleError('invalid_bundle_archive', 400, 'Invalid bundle magic header');
  }

  let offset = BUNDLE_MAGIC.length;
  const budget = { remainingBytes: maxBytes, remainingFiles: maxFiles };
  const files: BundleImportResult['files'] = [];
  let totalBytes = 0;
  let sawEndSentinel = false;
  const rejectExistingDirty = landing === 'slot_overlay' ? (options?.rejectExistingDirty ?? true) : false;

  while (offset + 4 <= rawStream.length) {
    const headerLen = rawStream.readUInt32BE(offset);
    offset += 4;

    if (headerLen === 0) {
      sawEndSentinel = true;
      break;
    }

    if (headerLen > MAX_ENTRY_HEADER_BYTES || offset + headerLen > rawStream.length) {
      throw new A2ABundleError('invalid_bundle_archive', 400, 'Invalid bundle entry header length');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawStream.subarray(offset, offset + headerLen).toString('utf8'));
    } catch {
      throw new A2ABundleError('invalid_bundle_archive', 400, 'Invalid bundle entry header JSON');
    }
    offset += headerLen;

    const header = parsed as Partial<BundleEntryHeader>;
    if (
      typeof header.relativePosix !== 'string' ||
      typeof header.size !== 'number' ||
      !Number.isInteger(header.size) ||
      header.size < 0 ||
      typeof header.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(header.sha256)
    ) {
      throw new A2ABundleError('invalid_bundle_archive', 400, 'Malformed bundle entry header');
    }

    if (offset + header.size > rawStream.length) {
      throw new A2ABundleError('invalid_bundle_archive', 400, 'Truncated bundle entry payload');
    }

    const payload = rawStream.subarray(offset, offset + header.size);
    offset += header.size;

    const entryHeader: BundleEntryHeader = {
      relativePosix: header.relativePosix,
      size: header.size,
      sha256: header.sha256,
    };

    const targetPath = await verifySafeBundleTarget(landingRoot, entryHeader.relativePosix, {
      rejectExistingDirty,
    });
    await writeVerifiedBundleFile(targetPath, singleBufferChunk(payload), entryHeader, budget);

    totalBytes += entryHeader.size;
    files.push({
      relativePosix: entryHeader.relativePosix,
      hostPath: targetPath,
      size: entryHeader.size,
      sha256: entryHeader.sha256,
    });
  }

  if (!sawEndSentinel) {
    throw new A2ABundleError('invalid_bundle_archive', 400, 'Missing bundle end sentinel');
  }

  return {
    landing,
    landingRoot,
    bundleSha256,
    fileCount: files.length,
    totalBytes,
    files,
  };
}
