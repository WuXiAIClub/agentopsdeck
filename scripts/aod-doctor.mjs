#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { platform, version as nodeVersion } from 'node:process';
import { fileURLToPath } from 'node:url';

export function checkNodeVersion(ver = nodeVersion) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(ver);
  if (!match) return { ok: false, version: ver, reason: 'unparseable' };
  const [major, minor] = [Number(match[1]), Number(match[2])];
  const ok = major > 22 || (major === 22 && minor >= 16);
  return { ok, version: ver, required: '>=22.16.0' };
}

export function probeBinary(name) {
  const finder = platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(finder, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return { found: Boolean(out), path: out.split(/\r?\n/)[0] || null };
  } catch {
    return { found: false, path: null };
  }
}

export function runDoctor() {
  const node = checkNodeVersion();
  const binaries = {
    git: probeBinary('git'),
    codex: probeBinary(platform === 'win32' ? 'codex.cmd' : 'codex'),
    claude: probeBinary('claude'),
    copilot: probeBinary('copilot'),
    python3: probeBinary(platform === 'win32' ? 'python' : 'python3'),
  };
  return { ok: node.ok && binaries.git.found, platform, node, binaries };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = runDoctor();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
}
