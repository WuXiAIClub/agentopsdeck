import { dirname, join, parse, win32 } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { assertWindowsPrivatePath, canonicalPrivatePath, windowsWorkerEnvironment } from '../connector/windows-private-worker.js';
import type { AntigravityConfig } from './config.js';

const failure = () => Error('Antigravity private environment could not be verified');
const SUPPORTED_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(['linux', 'darwin', 'win32']);

export function isAntigravitySupportedPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return SUPPORTED_PLATFORMS.has(platform);
}

export function antigravityEnvironment(
  config: AntigravityConfig,
  platform: NodeJS.Platform = process.platform,
  host: { execPath: string; env: NodeJS.ProcessEnv } = process,
): NodeJS.ProcessEnv {
  if (!isAntigravitySupportedPlatform(platform)) throw failure();
  if (platform === 'win32') {
    const base = windowsWorkerEnvironment(config.homeDirectory, host);
    return {
      ...base,
      XDG_CONFIG_HOME: win32.join(config.homeDirectory, 'config'),
      XDG_CACHE_HOME: win32.join(config.homeDirectory, 'cache'),
      XDG_DATA_HOME: win32.join(config.homeDirectory, 'data'),
      TMPDIR: win32.join(config.homeDirectory, 'tmp'),
    };
  }
  const pathEntries = [dirname(host.execPath), '/usr/bin', '/bin'];
  if (platform === 'darwin') {
    pathEntries.splice(1, 0, '/opt/homebrew/bin', '/usr/local/bin');
  }
  return {
    PATH: Array.from(new Set(pathEntries)).join(':'),
    LANG: 'C.UTF-8',
    HOME: config.homeDirectory,
    XDG_CONFIG_HOME: join(config.homeDirectory, 'config'),
    XDG_CACHE_HOME: join(config.homeDirectory, 'cache'),
    XDG_DATA_HOME: join(config.homeDirectory, 'data'),
    TMPDIR: join(config.homeDirectory, 'tmp'),
  };
}

export function verifyAntigravityEnvironment(config: AntigravityConfig) {
  try { verifyPrivatePaths(config); }
  catch { throw failure(); }
}

function verifyPrivatePaths(config: AntigravityConfig) {
  if (!isAntigravitySupportedPlatform(process.platform)) throw failure();
  if (process.platform === 'win32') {
    for (const path of [config.homeDirectory, config.workspace, config.command]) {
      const stat = lstatSync(path);
      if (path === parse(path).root || stat.isSymbolicLink() || !canonicalPrivatePath(path)) throw failure();
      if (path === config.command) {
        if (!stat.isFile()) throw failure();
      } else {
        if (!stat.isDirectory()) throw failure();
        if (path === config.homeDirectory) assertWindowsPrivatePath(path);
      }
    }
    for (const name of ['config', 'cache', 'data', 'tmp']) {
      const path = join(config.homeDirectory, name), stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory() || !canonicalPrivatePath(path)) throw failure();
      assertWindowsPrivatePath(path);
    }
    return;
  }
  if (!process.getuid) throw failure();
  for (const path of [config.homeDirectory, config.workspace, config.command]) {
    const stat = lstatSync(path);
    if (path === parse(path).root || stat.isSymbolicLink() || realpathSync(path) !== path || stat.mode & 0o022) throw failure();
    if (path === config.command) {
      if (!stat.isFile() || !(stat.mode & 0o111)) throw failure();
    } else if (!stat.isDirectory() || stat.uid !== process.getuid()
      || path === config.homeDirectory && (stat.mode & 0o777) !== 0o700) throw failure();
  }
  for (const name of ['config', 'cache', 'data', 'tmp']) {
    const path = join(config.homeDirectory, name), stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(path) !== path
      || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) throw failure();
  }
}
