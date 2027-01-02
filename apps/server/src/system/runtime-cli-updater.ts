import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { isCompatibleCopilotCliVersion, isCompatibleCopilotSdkVersion } from '../copilot/dispatch-adapter.js';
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

export function resolveBinaryOnPath(
  command: string | undefined,
  envPath: string | undefined = process.env.PATH,
  fileExists: (candidate: string) => boolean = existsSync,
): string | undefined {
  if (!command || !command.trim()) return undefined;
  const trimmed = command.trim();
  if (trimmed.includes('/') || trimmed.includes('\\')) return trimmed;
  if (!envPath) return trimmed;
  const exts = process.platform === 'win32' ? ['', '.cmd', '.exe', '.bat'] : [''];
  for (const dir of envPath.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, trimmed + ext);
      if (fileExists(candidate)) return candidate;
    }
  }
  return trimmed;
}

export function detectRuntimeInstallMethod(
  runtime: RuntimeCliId,
  path: string | undefined,
  resolveRealPath: (p: string) => string = realpathSync,
): RuntimeCliInstallMethod {
  if (!path) return 'missing';
  if (runtime === 'ghcp') return 'sdk';
  if (runtime === 'agy') return 'builtin';
  const located = resolveBinaryOnPath(path);
  if (!located) return 'missing';
  let resolved = located;
  try {
    resolved = resolveRealPath(located);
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
  private readonly lastScheduledAttempt = new Map<RuntimeCliId, number>();
  private schedulerTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private state: PersistedState = { runtimes: {} };

  constructor(private readonly hooks: RuntimeCliUpdateHooks) {
    this.statePath = join(hooks.stateDir, '.agentopsdeck-runtime-cli-updates.json');
    this.runner = hooks.runner ?? defaultRunner;
    this.resolveRealPath = hooks.resolveRealPath ?? realpathSync;
    this.nowFn = hooks.now ?? Date.now;
    this.load();
  }

  startScheduler(checkEveryMs = 15 * 60_000): void {
    if (this.closed || this.schedulerTimer) return;
    this.schedulerTimer = setInterval(() => {
      if (this.closed) return;
      void this.runScheduledTick().catch(() => undefined);
    }, checkEveryMs);
    this.schedulerTimer.unref?.();
  }

  async runScheduledTick(): Promise<RuntimeCliStatus[]> {
    if (this.closed) return [];
    const results: RuntimeCliStatus[] = [];
    const now = this.nowFn();
    for (const runtime of RUNTIME_IDS) {
      if (this.closed) break;
      const status = this.entry(runtime);
      if (!status.schedule.enabled) continue;
      if (status.installMethod === 'missing' || status.installMethod === 'manual') continue;
      const intervalMs = status.schedule.intervalHours * 3_600_000;
      const lastUpdated = status.lastUpdatedAt ?? 0;
      const lastAttempt = this.lastScheduledAttempt.get(runtime) ?? 0;
      const retryBackoffMs = Math.min(3_600_000, intervalMs);
      if (now - lastUpdated < intervalMs || now - lastAttempt < retryBackoffMs) continue;
      this.lastScheduledAttempt.set(runtime, now);
      results.push(await this.apply(runtime));
    }
    return results;
  }

  close(): void {
    this.closed = true;
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = undefined;
    }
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
    const installDir = join(parent, `.copilot-sdk-install-${id}`);
    const stagingDir = join(parent, `.copilot-sdk-staging-${id}`);
    const backupDir = join(parent, `.copilot-sdk-backup-${id}`);
    try {
      await mkdir(installDir, { recursive: true, mode: 0o700 });
      await writeFile(join(installDir, 'package.json'), '{"name":"aod-copilot-sdk-staging","private":true}\n', { encoding: 'utf8', mode: 0o600 });
      await this.runner('npm', ['install', '--no-save', '--no-audit', '--no-fund', '@github/copilot-sdk@latest'], {
        env,
        timeoutMs: 180_000,
        cwd: installDir,
      });
      const installedPkg = join(installDir, 'node_modules', '@github', 'copilot-sdk');
      if (existsSync(join(installedPkg, 'package.json'))) {
        await cp(installedPkg, stagingDir, { recursive: true, dereference: true });
        // Preserve transitive runtime dependencies alongside the package when installed by npm.
        const installNodeModules = join(installDir, 'node_modules');
        const stagedNodeModules = join(stagingDir, 'node_modules');
        if (existsSync(installNodeModules) && !existsSync(stagedNodeModules)) {
          await cp(installNodeModules, stagedNodeModules, { recursive: true, dereference: true });
          await rm(join(stagedNodeModules, '@github', 'copilot-sdk'), { recursive: true, force: true }).catch(() => undefined);
        }
        // Stamp copilotCliVersion from the bundled @github/copilot package if missing on the SDK manifest.
        const stagedManifestPath = join(stagingDir, 'package.json');
        const manifest = JSON.parse(await readFile(stagedManifestPath, 'utf8')) as Record<string, unknown>;
        if (typeof manifest.copilotCliVersion !== 'string') {
          const cliPkgPath = join(installNodeModules, '@github', 'copilot', 'package.json');
          if (existsSync(cliPkgPath)) {
            const cliManifest = JSON.parse(await readFile(cliPkgPath, 'utf8')) as { version?: unknown };
            if (typeof cliManifest.version === 'string') {
              manifest.copilotCliVersion = cliManifest.version;
              await writeFile(stagedManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
            }
          }
        }
        if (
          manifest.name !== '@github/copilot-sdk'
          || !isCompatibleCopilotSdkVersion(manifest.version)
          || (typeof manifest.copilotCliVersion === 'string' && !isCompatibleCopilotCliVersion(manifest.copilotCliVersion))
          || !existsSync(join(stagingDir, 'dist', 'index.js'))
        ) {
          current.lastResult = 'failed';
          current.lastMessage = 'Staged Copilot SDK failed manifest compatibility validation';
          return;
        }
      } else if (existsSync(join(installDir, 'package.json'))) {
        // Fallback for custom runners that populate cwd directly.
        await cp(installDir, stagingDir, { recursive: true });
      } else {
        current.lastResult = 'failed';
        current.lastMessage = 'Copilot SDK install produced no package';
        return;
      }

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
      const updatedManifest = JSON.parse(await readFile(join(sdkDir, 'package.json'), 'utf8').catch(() => '{}')) as { version?: unknown };
      if (typeof updatedManifest.version === 'string') current.currentVersion = updatedManifest.version;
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
      await rm(installDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
