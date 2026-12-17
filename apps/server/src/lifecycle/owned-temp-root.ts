import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Process-owned temporary root under `<dataDir>/tmp/<bootId>`.
 * Once the single-owner SQLite lock is acquired, prior boot directories can be
 * swept safely without risking deletion of another live instance's temp files.
 */
export async function prepareOwnedTempRoot(dataDir: string, bootId: string = randomUUID()): Promise<{ root: string; bootId: string }> {
  const base = join(dataDir, 'tmp');
  const root = join(base, bootId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  return { root, bootId };
}

export async function sweepStaleOwnedTempRoots(dataDir: string, currentBootId: string): Promise<string[]> {
  const base = join(dataDir, 'tmp');
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (entry.name === currentBootId) continue;
    await rm(join(base, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}
