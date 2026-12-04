import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import os from 'node:os';
import type { ServerConfig } from '../config.js';
import type { ConnectorMachineAuthority } from './machine-authority.js';
import type { TerminalTarget } from './terminals.js';
import { ChangeSignal } from '../utils/change-signal.js';
import { LOCAL_CREDENTIAL_IDENTITIES } from './local-credential-plan.js';

export type LocalTerminalAccessStatus = {
  enabled: boolean;
  configuredByEnv: boolean;
  hasLocalTarget: boolean;
};

export type LocalTerminalAccessController = {
  readonly enabled: boolean;
  readonly configuredByEnv: boolean;
  status(): LocalTerminalAccessStatus;
  setEnabled(next: boolean): LocalTerminalAccessStatus;
  resolveTargets(): TerminalTarget[];
  wrapAuthority(base: ConnectorMachineAuthority): ConnectorMachineAuthority;
};

function defaultLocalShellTarget(): TerminalTarget {
  const home = os.homedir() || '/';
  const cwd = process.cwd() && isAbsolute(process.cwd()) ? process.cwd() : home;
  const candidateShell = process.env.SHELL;
  const executable = candidateShell && isAbsolute(candidateShell) && existsSync(candidateShell)
    ? candidateShell
    : (process.platform === 'win32'
      ? (process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe')
      : (existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'));
  const rawPath = process.env.PATH || (process.platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/local/bin:/usr/bin:/bin');
  return {
    id: 'local-shell',
    label: 'Local shell',
    kind: 'local',
    local: true,
    tokenIds: [],
    executable,
    args: [],
    cwd,
    home,
    path: rawPath,
  };
}

function readPersistedEnabled(stateFile: string | undefined): boolean | undefined {
  if (!stateFile) return undefined;
  try {
    if (!existsSync(stateFile)) return undefined;
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as { enabled?: unknown };
    return typeof parsed?.enabled === 'boolean' ? parsed.enabled : undefined;
  } catch {
    return undefined;
  }
}

function writePersistedEnabled(stateFile: string | undefined, enabled: boolean): void {
  if (!stateFile) return;
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    const tempFile = `${stateFile}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tempFile, JSON.stringify({ enabled, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    renameSync(tempFile, stateFile);
  } catch {
    // Persistence failure must not crash the running connector; in-memory state still applies.
  }
}

export function createLocalTerminalAccessController(
  config: Pick<ServerConfig, 'terminalTargets' | 'terminalLocalAccess'>,
  stateFile?: string,
): LocalTerminalAccessController {
  const configuredTargets = config.terminalTargets ?? [];
  const configuredByEnv = config.terminalLocalAccess === true && configuredTargets.some(target => target.local === true);
  const persisted = readPersistedEnabled(stateFile);
  let runtimeOverride: boolean | undefined = persisted;
  const localChanges = new ChangeSignal();

  const isEnabled = () => (runtimeOverride !== undefined ? runtimeOverride : configuredByEnv);

  const resolveTargets = (): TerminalTarget[] => {
    if (!isEnabled()) return configuredTargets;
    if (configuredTargets.some(target => target.local === true)) return configuredTargets;
    return [...configuredTargets, defaultLocalShellTarget()];
  };

  const status = (): LocalTerminalAccessStatus => {
    const enabled = isEnabled();
    const targets = resolveTargets();
    return {
      enabled,
      configuredByEnv,
      hasLocalTarget: targets.some(target => target.local === true),
    };
  };

  const setEnabled = (next: boolean): LocalTerminalAccessStatus => {
    const previous = isEnabled();
    runtimeOverride = Boolean(next);
    writePersistedEnabled(stateFile, runtimeOverride);
    if (previous !== runtimeOverride) localChanges.notify();
    return status();
  };

  const wrapAuthority = (base: ConnectorMachineAuthority): ConnectorMachineAuthority => {
    const combinedChanges = {
      get revision() {
        return base.changes.revision + localChanges.revision;
      },
      wait(revision: number, signal: AbortSignal, timeoutMs?: number): Promise<void> {
        const currentBase = base.changes.revision;
        const currentLocal = localChanges.revision;
        if (signal.aborted || currentBase + currentLocal !== revision) return Promise.resolve();
        const raceController = new AbortController();
        const combinedSignal = AbortSignal.any([signal, raceController.signal]);
        return Promise.race([
          base.changes.wait(currentBase, combinedSignal, timeoutMs),
          localChanges.wait(currentLocal, combinedSignal, timeoutMs),
        ]).finally(() => {
          raceController.abort();
        });
      },
    };

    const isLocalDaily = (tokenId: string) => tokenId === LOCAL_CREDENTIAL_IDENTITIES.daily;

    return {
      changes: combinedChanges,
      authenticate: request => base.authenticate(request),
      async requireScope(request, scope) {
        if (scope === 'terminals:use') {
          const principal = await base.authenticate(request);
          if (!principal) return undefined;
          if (isLocalDaily(principal.tokenId)) {
            if (!isEnabled()) return undefined;
            const scopes = principal.scopes.includes('terminals:use')
              ? principal.scopes
              : [...principal.scopes, 'terminals:use' as const];
            return { ...principal, scopes };
          }
        }
        return base.requireScope(request, scope);
      },
      async hasScope(tokenId, scope) {
        if (scope === 'terminals:use' && isLocalDaily(tokenId)) {
          return isEnabled();
        }
        return base.hasScope(tokenId, scope);
      },
    };
  };

  return {
    get enabled() { return isEnabled(); },
    get configuredByEnv() { return configuredByEnv; },
    status,
    setEnabled,
    resolveTargets,
    wrapAuthority,
  };
}
