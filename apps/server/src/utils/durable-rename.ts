import { renameSync } from 'node:fs';
import { rename } from 'node:fs/promises';

const TRANSIENT_WIN32_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export function isTransientWin32RenameError(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && TRANSIENT_WIN32_CODES.has((error as NodeJS.ErrnoException | null)?.code ?? '');
}

export async function durableRename(
  from: string,
  to: string,
  options: { attempts?: number; platform?: NodeJS.Platform; renameFn?: (a: string, b: string) => Promise<void> } = {},
): Promise<void> {
  const attempts = options.attempts ?? 8;
  const platform = options.platform ?? process.platform;
  const fn = options.renameFn ?? rename;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn(from, to);
    } catch (error) {
      if (!isTransientWin32RenameError(error, platform) || attempt >= attempts) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(15 * 2 ** attempt, 400)));
    }
  }
}

export function durableRenameSync(
  from: string,
  to: string,
  options: { attempts?: number; platform?: NodeJS.Platform; renameFn?: (a: string, b: string) => void } = {},
): void {
  const attempts = options.attempts ?? 4;
  const platform = options.platform ?? process.platform;
  const fn = options.renameFn ?? renameSync;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return fn(from, to);
    } catch (error) {
      if (!isTransientWin32RenameError(error, platform) || attempt >= attempts) throw error;
      Atomics.wait(pause, 0, 0, 10 * 2 ** attempt);
    }
  }
}
