import { arch, cpus, freemem, hostname, platform, release, totalmem } from 'node:os';
import type { AodSelfUpdateSnapshot, ConnectorHostInfo } from '@agentopsdeck/shared';

export function collectConnectorHostInfo(selfUpdate?: AodSelfUpdateSnapshot): ConnectorHostInfo {
  let cpuCount: number | undefined;
  try {
    cpuCount = cpus().length;
  } catch {
    cpuCount = undefined;
  }
  return {
    hostname: hostname(),
    platform: platform(),
    arch: arch(),
    release: release(),
    nodeVersion: process.version,
    uptimeSec: Math.max(0, Math.floor(process.uptime())),
    ...(cpuCount !== undefined ? { cpus: cpuCount } : {}),
    totalMemoryBytes: totalmem(),
    freeMemoryBytes: freemem(),
    ...(selfUpdate
      ? {
          selfUpdate: {
            enabled: selfUpdate.enabled,
            configured: selfUpdate.configured,
            branch: selfUpdate.branch,
            ...(selfUpdate.currentTag ? { currentTag: selfUpdate.currentTag } : {}),
            ...(selfUpdate.latestTag ? { latestTag: selfUpdate.latestTag } : {}),
            ...(selfUpdate.hasNewReleaseTag !== undefined ? { hasNewReleaseTag: selfUpdate.hasNewReleaseTag } : {}),
            phase: selfUpdate.phase,
          },
        }
      : {}),
  };
}
