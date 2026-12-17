import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { currentWorkerCgroup, WORKER_SCOPE_ENV } from './private-worker-scope.js';
import { WindowsWorkerJob } from './windows-worker-job.js';

const execFileAsync = promisify(execFile);

/** Linux /proc field 5. comm may contain spaces and ')' characters. */
export function linuxProcessGroup(stat: string): number {
  const end = stat.lastIndexOf(')');
  const fields = stat.slice(end + 1).trim().split(/\s+/);
  const group = Number(fields[2]);
  if (end < 2 || !Number.isSafeInteger(group) || group < 0) throw new Error('Worker process ownership unconfirmed');
  return group;
}

/** Parse `ps -axo pid=,pgid=` output to verify process-group ownership on macOS. */
export function parsePosixProcessGroupTable(output: string): Array<{ pid: number; pgid: number }> {
  const rows: Array<{ pid: number; pgid: number }> = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const pgid = Number(parts[1]);
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(pgid) && pgid >= 0) {
      rows.push({ pid, pgid });
    }
  }
  return rows;
}

async function darwinWorkerGroupEmpty(): Promise<boolean> {
  const { stdout } = await execFileAsync('/bin/ps', ['-axo', 'pid=,pgid='], {
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const rows = parsePosixProcessGroupTable(stdout);
  const selfRow = rows.find(row => row.pid === process.pid);
  if (!selfRow || selfRow.pgid !== process.pid) {
    throw new Error('Worker process ownership unconfirmed');
  }
  return !rows.some(row => row.pid !== process.pid && row.pgid === process.pid);
}

/** Only the LIVE detached worker may call this. Never use a saved leader PID
 * after exit. Disabled detaching tools are a prerequisite, not an OS sandbox. */
export async function privateWorkerGroupEmpty(): Promise<boolean> {
  if (process.platform === 'win32') return WindowsWorkerJob.empty();
  if (process.platform === 'darwin') return darwinWorkerGroupEmpty();
  if (process.platform !== 'linux' || linuxProcessGroup(await readFile('/proc/self/stat', 'utf8')) !== process.pid) {
    throw new Error('Worker process ownership unconfirmed');
  }
  const scope = process.env[WORKER_SCOPE_ENV];
  if (scope) {
    if (currentWorkerCgroup() !== scope) throw new Error('Worker execution scope unconfirmed');
    // Include descendants that used setsid and any nested cgroups. Only this
    // still-live worker is excluded; ordinary process-group rules remain below.
    const empty = async (directory: string): Promise<boolean> => {
      const pids = (await readFile(join(directory, 'cgroup.procs'), 'utf8')).trim().split(/\s+/).filter(Boolean);
      if (pids.some(pid => Number(pid) !== process.pid)) return false;
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory() && !await empty(join(directory, entry.name))) return false;
      }
      return true;
    };
    if (!await empty(scope)) return false;
  }
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const stat = await readFile(`/proc/${name}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/)[0];
      if (!['Z', 'X'].includes(state ?? '') && linuxProcessGroup(stat) === process.pid) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  return true;
}

export async function waitForPrivateWorkerGroup(timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await privateWorkerGroupEmpty())) {
    if (performance.now() >= deadline) throw new Error('Private worker descendants remain active');
    await delay(25);
  }
}
