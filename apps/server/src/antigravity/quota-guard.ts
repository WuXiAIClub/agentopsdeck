import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  DEFAULT_ANTIGRAVITY_WEEKLY_QUOTA_GUARD_ACTION,
  evaluateAntigravityWeeklyQuotaGuard,
  parseAntigravityWeeklyQuotaGuardPolicy,
  weeklyQuotaGuardToWaitState,
  type AntigravityQuotaGuardSnapshot,
  type AntigravityQuotaWaitState,
  type AntigravityUsage,
  type AntigravityWeeklyQuotaGuardPolicy,
  type AntigravityWeeklyQuotaGuardStatus,
} from '@agentopsdeck/shared';
import type { AntigravityConfig } from './config.js';
import { createAntigravityUsageReader } from './usage.js';

const MAX_TIMEOUT_CHUNK_MS = 2_000_000_000;
const GUARD_POLL_INTERVAL_MS = 60_000;

export type AntigravityWeeklyQuotaGuardListener = {
  onStateChange?: (status: AntigravityWeeklyQuotaGuardStatus) => void;
  onTrip?: (status: AntigravityWeeklyQuotaGuardStatus) => void;
  onLift?: () => void;
};

export type AntigravityWeeklyQuotaGuardOptions = {
  config: AntigravityConfig;
  readUsage?: (options?: { forceRefresh?: boolean }) => Promise<AntigravityUsage>;
  now?: () => number;
  pollIntervalMs?: number;
  persist?: boolean;
};

function policyFilePath(config: AntigravityConfig): string {
  return join(config.homeDirectory, 'data', 'weekly-quota-guard.json');
}

function readPersistedPolicy(filePath: string): AntigravityWeeklyQuotaGuardPolicy | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return parseAntigravityWeeklyQuotaGuardPolicy(raw);
  } catch {
    return undefined;
  }
}

async function writePersistedPolicy(filePath: string, policy: AntigravityWeeklyQuotaGuardPolicy): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.weekly-quota-guard.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(policy, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, filePath);
  } catch (error) {
    try { await rm(temp, { force: true }); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

/** Enforces a configurable weekly quota reserve percentage on the Antigravity Connector.
 * When remaining time in the weekly window exceeds 24 hours and remaining quota drops
 * to or below `reservePercent`, pauses active tasks and queues or rejects new inputs
 * until the weekly window reaches <= 24h remaining (or quota resets / policy lowers). */
export class AntigravityWeeklyQuotaGuard {
  private readonly config: AntigravityConfig;
  private readonly readUsageFn: (options?: { forceRefresh?: boolean }) => Promise<AntigravityUsage>;
  private readonly nowFn: () => number;
  private readonly pollIntervalMs: number;
  private readonly persist: boolean;
  private readonly filePath: string;
  private readonly listeners = new Set<AntigravityWeeklyQuotaGuardListener>();
  private policy: AntigravityWeeklyQuotaGuardPolicy;
  private loaded = false;
  private lastUsage: AntigravityUsage | undefined;
  private wasActive = false;
  private waitAnchorAt: number | undefined;
  private waitAnchorResumeAt: number | undefined;
  private liftTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private persistQueue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: AntigravityWeeklyQuotaGuardOptions) {
    this.config = structuredClone(options.config);
    this.readUsageFn = options.readUsage ?? createAntigravityUsageReader(this.config);
    this.nowFn = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? GUARD_POLL_INTERVAL_MS;
    this.persist = options.persist !== false;
    this.filePath = policyFilePath(this.config);
    this.policy = {
      reservePercent: this.config.weeklyQuotaReservePercent ?? 0,
      action: this.config.weeklyQuotaReserveAction ?? DEFAULT_ANTIGRAVITY_WEEKLY_QUOTA_GUARD_ACTION,
    };
  }

  private ensureLoaded(): void {
    if (this.loaded || this.closed) return;
    this.loaded = true;
    if (this.persist) {
      const persisted = readPersistedPolicy(this.filePath);
      if (persisted) this.policy = persisted;
    }
    this.syncTimers();
  }

  start(): void {
    this.ensureLoaded();
  }

  subscribe(listener: AntigravityWeeklyQuotaGuardListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getPolicy(): AntigravityWeeklyQuotaGuardPolicy {
    this.ensureLoaded();
    return { ...this.policy };
  }

  async updatePolicy(input: unknown): Promise<AntigravityQuotaGuardSnapshot> {
    this.ensureLoaded();
    const parsed = parseAntigravityWeeklyQuotaGuardPolicy(input);
    if (!parsed) throw Error('Invalid Antigravity weekly quota guard policy');
    this.policy = parsed;
    if (this.persist) {
      const snapshot = { ...parsed };
      const write = this.persistQueue.then(
        () => writePersistedPolicy(this.filePath, snapshot),
        () => writePersistedPolicy(this.filePath, snapshot),
      );
      this.persistQueue = write.catch(() => undefined);
      await write;
    }
    this.syncTimers();
    if (parsed.reservePercent > 0) {
      try {
        this.lastUsage = await this.readUsageFn();
      } catch {
        /* Keep last known usage snapshot if /usage fails transiently. */
      }
    }
    const status = this.reconcileStatus(undefined, true);
    return { policy: this.getPolicy(), status };
  }

  async readUsage(options?: { forceRefresh?: boolean }): Promise<AntigravityUsage> {
    this.ensureLoaded();
    const usage = await this.readUsageFn(options);
    this.lastUsage = usage;
    this.reconcileStatus();
    return usage;
  }

  async readUsageAndSnapshot(
    model?: string,
    options?: { forceRefresh?: boolean },
  ): Promise<{ usage: AntigravityUsage; quotaGuard: AntigravityQuotaGuardSnapshot }> {
    const usage = await this.readUsage(options);
    return {
      usage,
      quotaGuard: {
        policy: this.getPolicy(),
        status: this.cachedStatus(model),
      },
    };
  }

  cachedStatus(model?: string): AntigravityWeeklyQuotaGuardStatus {
    this.ensureLoaded();
    return evaluateAntigravityWeeklyQuotaGuard(this.lastUsage, this.policy, this.nowFn(), { model });
  }

  snapshot(model?: string): AntigravityQuotaGuardSnapshot {
    this.ensureLoaded();
    return {
      policy: this.getPolicy(),
      status: this.cachedStatus(model),
    };
  }

  getQuotaWait(model?: string): AntigravityQuotaWaitState | undefined {
    const now = this.nowFn();
    const status = this.cachedStatus(model);
    if (!status.active || !status.resumeAt || status.resumeAt <= now) return undefined;
    if (this.waitAnchorAt === undefined || this.waitAnchorResumeAt === undefined
      || Math.abs(this.waitAnchorResumeAt - status.resumeAt) > 60_000) {
      this.waitAnchorAt = now;
      this.waitAnchorResumeAt = status.resumeAt;
    }
    return weeklyQuotaGuardToWaitState(status, now, this.waitAnchorAt);
  }

  async evaluate(model?: string): Promise<AntigravityWeeklyQuotaGuardStatus> {
    this.ensureLoaded();
    if (this.closed || this.policy.reservePercent <= 0) {
      return this.reconcileStatus(model);
    }
    try {
      this.lastUsage = await this.readUsageFn();
    } catch {
      /* Preserve last known usage on transient refresh failure. */
    }
    return this.reconcileStatus(model);
  }

  async shouldPauseDispatch(model?: string): Promise<AntigravityWeeklyQuotaGuardStatus> {
    return this.evaluate(model);
  }

  async shouldRejectInput(model?: string): Promise<AntigravityWeeklyQuotaGuardStatus> {
    const status = await this.evaluate(model);
    return status.active && status.action === 'reject'
      ? status
      : { ...status, active: false };
  }

  close(): void {
    this.closed = true;
    this.clearLiftTimer();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.listeners.clear();
  }

  private reconcileStatus(model?: string, forceNotify = false): AntigravityWeeklyQuotaGuardStatus {
    const overall = evaluateAntigravityWeeklyQuotaGuard(this.lastUsage, this.policy, this.nowFn());
    const previouslyActive = this.wasActive;
    this.wasActive = overall.active;
    if (overall.active && overall.resumeAt) {
      if (this.waitAnchorAt === undefined || this.waitAnchorResumeAt === undefined
        || Math.abs(this.waitAnchorResumeAt - overall.resumeAt) > 60_000) {
        this.waitAnchorAt = this.nowFn();
        this.waitAnchorResumeAt = overall.resumeAt;
      }
      this.armLiftTimer(overall.resumeAt);
    } else {
      this.waitAnchorAt = undefined;
      this.waitAnchorResumeAt = undefined;
      this.clearLiftTimer();
    }
    if (!this.closed) {
      if (overall.active && !previouslyActive) {
        for (const listener of this.listeners) {
          try { listener.onTrip?.(overall); } catch { /* ignore observer errors */ }
        }
      } else if (!overall.active && previouslyActive) {
        for (const listener of this.listeners) {
          try { listener.onLift?.(); } catch { /* ignore observer errors */ }
        }
      }
      if (overall.active !== previouslyActive || forceNotify) {
        for (const listener of this.listeners) {
          try { listener.onStateChange?.(overall); } catch { /* ignore observer errors */ }
        }
      }
    }
    return model ? evaluateAntigravityWeeklyQuotaGuard(this.lastUsage, this.policy, this.nowFn(), { model }) : overall;
  }

  private syncTimers(): void {
    if (this.closed) return;
    if (this.policy.reservePercent <= 0) {
      this.clearLiftTimer();
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
      }
      return;
    }
    if (!this.pollTimer && this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        if (this.closed || this.policy.reservePercent <= 0) return;
        void this.evaluate().catch(() => { /* ignore transient poll failures */ });
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }
  }

  private clearLiftTimer(): void {
    if (this.liftTimer) {
      clearTimeout(this.liftTimer);
      this.liftTimer = undefined;
    }
  }

  private armLiftTimer(resumeAt: number): void {
    this.clearLiftTimer();
    if (this.closed) return;
    const remaining = Math.max(0, resumeAt - this.nowFn());
    const delayMs = Math.min(remaining, MAX_TIMEOUT_CHUNK_MS);
    this.liftTimer = setTimeout(() => {
      this.liftTimer = undefined;
      if (this.closed) return;
      if (this.nowFn() + 50 < resumeAt) {
        this.armLiftTimer(resumeAt);
        return;
      }
      void this.evaluate().catch(() => {
        this.reconcileStatus();
      });
    }, delayMs);
    this.liftTimer.unref?.();
  }
}
