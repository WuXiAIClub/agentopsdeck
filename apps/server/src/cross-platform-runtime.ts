/**
 * Cross-platform runtime helpers for Windows/macOS/Linux (XPL-04, XPL-05, XPL-06, XPL-08, XPL-10).
 */

export function buildChildProcessOptions(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { windowsHide: boolean; env: NodeJS.ProcessEnv } {
  return {
    windowsHide: true,
    env: {
      ...baseEnv,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      ...(platform === 'win32' ? { NO_COLOR: baseEnv.NO_COLOR ?? '1' } : {}),
    },
  };
}

export function resolveOpenClawCliCandidates(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') return ['openclaw.cmd', 'openclaw.exe', 'openclaw'];
  return ['openclaw'];
}

export function shutdownSignalsForPlatform(platform: NodeJS.Platform = process.platform): NodeJS.Signals[] {
  return platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
}
