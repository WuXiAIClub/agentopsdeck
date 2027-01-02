import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { cp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { filteredCommandEnv } from './self-update.js';

const execFileAsync = promisify(execFile);

export type RuntimeCliId = 'codex' | 'ghcp' | 'agy';
export type RuntimeCliInstallMethod = 'brew' | 'npm' | 'pnpm' | 'builtin' | 'sdk' | 'manual' | 'missing';

export type RuntimeCliSchedule = {
  enabled: boolean;
  intervalHours: number;
  idleOnly: boolean;
};

export type RuntimeCliStatus = {
  runtime: RuntimeCliId;
  installMethod: RuntimeCliInstallMethod;
  currentVersion: string | null;
  lastCheckedAt: number | null;
  lastUpdatedAt: number | null;
  lastResult: 'ok' | 'rolled_back' | 'skipped_busy' | 'failed' | null;
  lastMessage: string | null;
  updating: boolean;
  schedule: RuntimeCliSchedule;
};

type PersistedState = {
  runtimes: Partial<Record<RuntimeCliId, Omit<RuntimeCliStatus, 'runtime' | 'updating'>>>;
};

const DEFAULT_SCHEDULE: RuntimeCliSchedule = {
  enabled: false,
  intervalHours: 24,
  idleOnly: true,
};

const RUNTIME_IDS: readonly RuntimeCliId[] = ['codex', 'ghcp', 'agy'];

export type RuntimeCliCommandRunner = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

export type RuntimeCliUpdateHooks = {
  stateDir: string;
  codexBinary?: string;
  agyBinary?: string;
  copilotSdkDir?: string;
  runner?: RuntimeCliCommandRunner;
  resolveRealPath?: (path: string) => string;
  isIdle?: (runtime: RuntimeCliId) => boolean;
  setDrainHold?: (runtime: RuntimeCliId, held: boolean) => void;
  verifyRuntime?: (runtime: RuntimeCliId) => Promise<{ ok: boolean; reason?: string }>;
  now?: () => number;
};

function defaultRunner(
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; cwd?: string },
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, [...args], {
    env: options.env,
    timeout: options.timeoutMs,
    maxBuffer: 1024 * 1024,
    shell: false,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  }).then(({ stdout, stderr }) => ({ stdout: String(stdout), stderr: String(stderr) }));
}

export function detectRuntimeInstallMethod(
  runtime: RuntimeCliId,
  path: string | undefined,
  resolveRealPath: (p: string) => string = realpathSync,
): RuntimeCliInstallMethod {
  if (!path) return 'missing';
  if (runtime === 'ghcp') return 'sdk';
  if (runtime === 'agy') return 'builtin';
  let resolved = path;
  try {
    resolved = resolveRealPath(path);
  } catch {
    return 'missing';
  }
  const lower = resolved.toLowerCase();
  if (lower.includes('/cellar/') || lower.includes('/homebrew/')) return 'brew';
  if (lower.includes('/pnpm/')) return 'pnpm';
  if (lower.includes('/lib/node_modules/') || lower.includes('/npm/')) return 'npm';
  return 'manual';
}

export function allowlistedUpdateCommand(
  runtime: RuntimeCliId,
  method: RuntimeCliInstallMethod,
  agyBinary = 'agy',
): { file: string; args: readonly string[] } | undefined {
  if (runtime === 'codex') {
    if (method === 'brew') return { file: 'brew', args: ['upgrade', 'codex'] };
    if (method === 'npm') return { file: 'npm', args: ['install', '-g', '@openai/codex@latest'] };
    if (method === 'pnpm') return { file: 'pnpm', args: ['add', '-g', '@openai/codex@latest'] };
    return undefined;
  }
  if (runtime === 'agy' && method === 'builtin') {
    return { file: agyBinary, args: ['update'] };
  }
  return undefined;
}

function clampSchedule(input: Partial<RuntimeCliSchedule>, current: RuntimeCliSchedule): RuntimeCliSchedule {
  const intervalHours = typeof input.intervalHours === 'number' && Number.isFinite(input.intervalHours)
    ? Math.max(1, Math.min(720, Math.trunc(input.intervalHours)))
    : current.intervalHours;
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
    intervalHours,
    idleOnly: typeof input.idleOnly === 'boolean' ? input.idleOnly : current.idleOnly,
  };
}

function parseVersionLine(stdout: string): string | null {
  const match = /(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/.exec(stdout);
  return match ? match[1]! : null;
}

/**
 * Manages safe, allowlisted, per-runtime CLI updates (`codex`, `ghcp`, `agy`).
 * Always uses `execFile` (`shell: false`) with `filteredCommandEnv()`, per-runtime
 * drain holds, and staged atomic swap + preflight rollback for `@github/copilot-sdk`.
 */
export class RuntimeCliUpdateService {
  private readonly statePath: string;
  private readonly runner: RuntimeCliCommandRunner;
  private readonly resolveRealPath: (p: string) => string;
  private readonly nowFn: () => number;
  private readonly updating = new Set<RuntimeCliId>();
  private state: PersistedState = { runtimes: {} };

  constructor(private readonly hooks: RuntimeCliUpdateHooks) {
    this.statePath = join(hooks.stateDir, '.agentopsdeck-runtime-cli-updates.json');
    this.runner = hooks.runner ?? defaultRunner;
    this.resolveRealPath = hooks.resolveRealPath ?? realpathSync;
    this.nowFn = hooks.now ?? Date.now;
    this.load();
  }

  private load() {
    if (!existsSync(this.statePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as PersistedState;
      if (parsed && typeof parsed === 'object' && parsed.runtimes && typeof parsed.runtimes === 'object') {
        this.state = parsed;
      }
    } catch { /* start from clean state */ }
  }

  private async persist() {
    await mkdir(dirname(this.statePath), { recursive: true, mode: 0o700 });
    const temp = join(dirname(this.statePath), `.runtime-cli-updates.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, `${JSON.stringify(this.state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, this.statePath);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private targetPath(runtime: RuntimeCliId): string | undefined {
    if (runtime === 'codex') return this.hooks.codexBinary;
    if (runtime === 'agy') return this.hooks.agyBinary;
    return this.hooks.copilotSdkDir;
  }

  private entry(runtime: RuntimeCliId): RuntimeCliStatus {
    const saved = this.state.runtimes[runtime];
    const installMethod = detectRuntimeInstallMethod(runtime, this.targetPath(runtime), this.resolveRealPath);
    return {
      runtime,
      installMethod,
      currentVersion: saved?.currentVersion ?? null,
      lastCheckedAt: saved?.lastCheckedAt ?? null,
      lastUpdatedAt: saved?.lastUpdatedAt ?? null,
      lastResult: saved?.lastResult ?? null,
      lastMessage: saved?.lastMessage ?? null,
      updating: this.updating.has(runtime),
      schedule: saved?.schedule ? clampSchedule(saved.schedule, DEFAULT_SCHEDULE) : { ...DEFAULT_SCHEDULE },
    };
  }

  private saveEntry(status: RuntimeCliStatus) {
    const { runtime: _r, updating: _u, ...persisted } = status;
    this.state.runtimes[status.runtime] = persisted;
  }

  getStatus(): RuntimeCliStatus[] {
    return RUNTIME_IDS.map(id => this.entry(id));
  }

  async updateSchedule(runtime: RuntimeCliId, patch: Partial<RuntimeCliSchedule>): Promise<RuntimeCliStatus> {
    const current = this.entry(runtime);
    current.schedule = clampSchedule(patch, current.schedule);
    this.saveEntry(current);
    await this.persist();
    return this.entry(runtime);
  }

  async check(runtime: RuntimeCliId): Promise<RuntimeCliStatus> {
    const current = this.entry(runtime);
    const env = filteredCommandEnv();
    try {
      if (runtime === 'ghcp') {
        const sdkDir = this.hooks.copilotSdkDir;
        if (sdkDir && existsSync(join(sdkDir, 'package.json'))) {
          const manifest = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8')) as { version?: string };
          current.currentVersion = typeof manifest.version === 'string' ? manifest.version : null;
        }
      } else {
        const bin = this.targetPath(runtime);
        if (bin) {
          const { stdout } = await this.runner(bin, ['--version'], { env, timeoutMs: 15_000 });
          current.currentVersion = parseVersionLine(stdout);
        }
      }
      current.lastCheckedAt = this.nowFn();
      current.lastMessage = current.currentVersion ? `Detected ${current.currentVersion}` : 'Version unavailable';
    } catch (error) {
      current.lastCheckedAt = this.nowFn();
      current.lastMessage = error instanceof Error ? error.message.slice(0, 200) : 'Check failed';
    }
    this.saveEntry(current);
    await this.persist();
    return this.entry(runtime);
  }

  async apply(runtime: RuntimeCliId, options: { force?: boolean } = {}): Promise<RuntimeCliStatus> {
    if (this.updating.has(runtime)) {
      return this.entry(runtime);
    }
    const current = this.entry(runtime);
    if (!options.force && current.schedule.idleOnly && this.hooks.isIdle && !this.hooks.isIdle(runtime)) {
      current.lastResult = 'skipped_busy';
      current.lastMessage = 'Skipped because runtime has active sessions';
      this.saveEntry(current);
      await this.persist();
      return this.entry(runtime);
    }

    this.updating.add(runtime);
    this.hooks.setDrainHold?.(runtime, true);
    const env = filteredCommandEnv();
    try {
      if (runtime === 'ghcp') {
        await this.applyCopilotStaged(current, env);
      } else {
        const cmd = allowlistedUpdateCommand(runtime, current.installMethod, this.hooks.agyBinary);
        if (!cmd) {
          current.lastResult = 'failed';
          current.lastMessage = `Automatic update unavailable for install method: ${current.installMethod}`;
        } else {
          await this.runner(cmd.file, cmd.args, { env, timeoutMs: 180_000 });
          const verification = this.hooks.verifyRuntime
            ? await this.hooks.verifyRuntime(runtime)
            : { ok: true };
          if (!verification.ok) {
            current.lastResult = 'failed';
            current.lastMessage = verification.reason ?? 'Post-update verification failed';
          } else {
            current.lastResult = 'ok';
            current.lastUpdatedAt = this.nowFn();
            current.lastMessage = `Updated via ${current.installMethod}`;
          }
        }
      }
    } catch (error) {
      current.lastResult = 'failed';
      current.lastMessage = error instanceof Error ? error.message.slice(0, 200) : 'Update failed';
    } finally {
      this.hooks.setDrainHold?.(runtime, false);
      this.updating.delete(runtime);
    }
    this.saveEntry(current);
    await this.persist();
    return this.entry(runtime);
  }

  private async applyCopilotStaged(current: RuntimeCliStatus, env: NodeJS.ProcessEnv) {
    const sdkDir = this.hooks.copilotSdkDir;
    if (!sdkDir || !existsSync(sdkDir)) {
      current.lastResult = 'failed';
      current.lastMessage = 'Copilot SDK directory not configured';
      return;
    }
    const parent = dirname(sdkDir);
    const id = randomUUID();
    const stagingDir = join(parent, `.copilot-sdk-staging-${id}`);
    const backupDir = join(parent, `.copilot-sdk-backup-${id}`);
    try {
      await cp(sdkDir, stagingDir, { recursive: true });
      await this.runner('npm', ['install', '--no-save', '@github/copilot-sdk@latest'], {
        env,
        timeoutMs: 180_000,
        cwd: stagingDir,
      });
      await rename(sdkDir, backupDir);
      await rename(stagingDir, sdkDir);
      const verification = this.hooks.verifyRuntime
        ? await this.hooks.verifyRuntime('ghcp')
        : { ok: true };
      if (!verification.ok) {
        // Automatic rollback on preflight failure.
        await rm(sdkDir, { recursive: true, force: true }).catch(() => undefined);
        await rename(backupDir, sdkDir);
        current.lastResult = 'rolled_back';
        current.lastMessage = verification.reason ?? 'Preflight failed; rolled back Copilot SDK';
        return;
      }
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
      current.lastResult = 'ok';
      current.lastUpdatedAt = this.nowFn();
      current.lastMessage = 'Updated Copilot SDK via staged atomic swap';
    } catch (error) {
      if (existsSync(backupDir) && !existsSync(sdkDir)) {
        await rename(backupDir, sdkDir).catch(() => undefined);
        current.lastResult = 'rolled_back';
      } else {
        current.lastResult = 'failed';
      }
      current.lastMessage = error instanceof Error ? error.message.slice(0, 200) : 'Copilot SDK update failed';
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
