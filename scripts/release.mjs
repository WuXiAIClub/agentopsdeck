import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatBuildNumber } from './write-build-info.mjs';
import { stageCandidateRelease, verifyCandidateRelease } from './stage-candidate-release.mjs';
import { reviewInventory } from './open-source-review.mjs';
import { syncReviewLedger } from './sync-review-ledger.mjs';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const VERSION_MANIFEST_FILES = [
  'package.json',
  'packages/shared/package.json',
  'apps/server/package.json',
  'apps/web/package.json',
];

export const PROTOCOL_FILE = 'packages/shared/src/protocol.ts';
export const OPENAPI_FILE = 'docs/api/openapi.json';
export const DEFAULT_REPO_URL = 'https://github.com/WuXiAIClub/agentopsdeck';

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:(?:\.(\d+))|(?:-rc\.(\d+))|(?:-preview\.([0-9A-Za-z.-]+)))?$/;
const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+(?:\.\d+|-rc\.\d+|-preview\.[0-9A-Za-z.-]+)?$/;

export function parseSemver(input) {
  if (typeof input !== 'string') return null;
  const match = SEMVER_RE.exec(input.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const previewNum = match[4] !== undefined ? Number(match[4]) : null;
  const rc = match[5] !== undefined ? Number(match[5]) : null;
  const previewLabel = match[6] ?? null;
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  if (rc !== null && (!Number.isSafeInteger(rc) || rc < 1)) return null;
  if (previewNum !== null && (!Number.isSafeInteger(previewNum) || previewNum < 0)) return null;
  const core = `${major}.${minor}.${patch}`;
  let normalized = core;
  if (previewNum !== null) {
    normalized = `${core}.${String(previewNum).padStart(3, '0')}`;
  } else if (rc !== null) {
    normalized = `${core}-rc.${rc}`;
  } else if (previewLabel !== null) {
    normalized = `${core}-preview.${previewLabel}`;
  }
  return {
    major,
    minor,
    patch,
    rc,
    previewNum,
    previewLabel,
    isPreview: previewNum !== null || rc !== null || previewLabel !== null,
    normalized,
    tag: `v${normalized}`,
  };
}

export function isPreviewReleaseTag(tag) {
  const parsed = parseSemver(tag);
  return Boolean(parsed && parsed.isPreview);
}

export function compareSemver(left, right) {
  const a = typeof left === 'string' ? parseSemver(left) : left;
  const b = typeof right === 'string' ? parseSemver(right) : right;
  if (!a || !b) throw new Error('Invalid semantic version');
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.isPreview && !b.isPreview) return 0;
  if (!a.isPreview) return 1;
  if (!b.isPreview) return -1;
  if (a.rc !== null && b.rc !== null) return a.rc - b.rc;
  if (a.previewNum !== null && b.previewNum !== null) return a.previewNum - b.previewNum;
  return a.normalized.localeCompare(b.normalized);
}

export function computeNextPreviewTag({ currentVersion, existingTags = [], baseVersionOverride } = {}) {
  const baseParsed = baseVersionOverride
    ? parseSemver(baseVersionOverride)
    : bumpSemver(currentVersion, 'patch');
  if (!baseParsed || baseParsed.isPreview) {
    throw new Error(`Invalid preview base version: ${baseVersionOverride ?? currentVersion}`);
  }
  const baseCore = `${baseParsed.major}.${baseParsed.minor}.${baseParsed.patch}`;
  let maxSeq = 0;
  for (const rawTag of existingTags) {
    const parsed = parseSemver(rawTag);
    if (!parsed || parsed.previewNum === null) continue;
    if (parsed.major === baseParsed.major && parsed.minor === baseParsed.minor && parsed.patch === baseParsed.patch) {
      if (parsed.previewNum > maxSeq) maxSeq = parsed.previewNum;
    }
  }
  const nextSeq = maxSeq + 1;
  const normalized = `${baseCore}.${String(nextSeq).padStart(3, '0')}`;
  return {
    baseVersion: baseCore,
    sequence: nextSeq,
    version: normalized,
    tag: `v${normalized}`,
  };
}

/**
 * Computes the next release version according to AgentOpsDeck's weekly release train:
 * - Weekly Friday train defaults to `patch` (1.0.0 -> 1.0.1 -> 1.0.2 ...).
 * - Significant feature milestone release uses `minor` (1.0.2 -> 1.1.0, then 1.1.1 -> 1.1.2 ...).
 * - Breaking architectural generation uses `major` (1.5.2 -> 2.0.0).
 * - Pre-release candidate before a major milestone uses `rc` (1.5.0 -> 2.0.0-rc.1 -> 2.0.0-rc.2).
 */
export function bumpSemver(current, bump = 'patch') {
  const parsed = parseSemver(current);
  if (!parsed) throw new Error(`Invalid current version: ${current}`);
  if (bump === 'minor') {
    return parseSemver(`${parsed.major}.${parsed.minor + 1}.0`);
  }
  if (bump === 'patch') {
    if (parsed.rc !== null) return parseSemver(`${parsed.major}.${parsed.minor}.${parsed.patch}`);
    return parseSemver(`${parsed.major}.${parsed.minor}.${parsed.patch + 1}`);
  }
  if (bump === 'major') {
    if (parsed.rc !== null && parsed.minor === 0 && parsed.patch === 0) {
      return parseSemver(`${parsed.major}.0.0`);
    }
    return parseSemver(`${parsed.major + 1}.0.0`);
  }
  if (bump === 'rc') {
    if (parsed.rc !== null) {
      return parseSemver(`${parsed.major}.${parsed.minor}.${parsed.patch}-rc.${parsed.rc + 1}`);
    }
    return parseSemver(`${parsed.major + 1}.0.0-rc.1`);
  }
  if (bump === 'preview') {
    if (parsed.previewNum !== null) {
      return parseSemver(`${parsed.major}.${parsed.minor}.${parsed.patch}.${String(parsed.previewNum + 1).padStart(3, '0')}`);
    }
    return parseSemver(`${parsed.major}.${parsed.minor}.${parsed.patch + 1}.001`);
  }
  throw new Error(`Unsupported bump type: ${bump}. Expected minor, patch, major, rc, or preview.`);
}

export function isValidReleaseTag(tag) {
  return typeof tag === 'string' && RELEASE_TAG_RE.test(tag);
}

/** Linear-time Conventional Commit classifier (ReDoS-safe). */
export function classifyCommit(subject, body = '') {
  const cleanSubject = String(subject ?? '').trim();
  const cleanBody = String(body ?? '');
  if (!cleanSubject) return { category: 'ignore', scope: '', description: '', prNumber: undefined };

  let prNumber;
  const prIdx = cleanSubject.lastIndexOf('(#');
  if (prIdx > 0 && cleanSubject.endsWith(')')) {
    const candidate = cleanSubject.slice(prIdx + 2, -1);
    if (/^\d+$/.test(candidate)) prNumber = Number(candidate);
  }

  const colonIdx = cleanSubject.indexOf(':');
  let type = '';
  let scope = '';
  let breaking = cleanBody.includes('BREAKING CHANGE:') || cleanBody.includes('BREAKING-CHANGE:');
  let description = cleanSubject;

  if (colonIdx > 0 && colonIdx <= 64) {
    let prefix = cleanSubject.slice(0, colonIdx).trim();
    if (prefix.endsWith('!')) {
      breaking = true;
      prefix = prefix.slice(0, -1).trim();
    }
    const openParen = prefix.indexOf('(');
    const closeParen = prefix.endsWith(')') ? prefix.length - 1 : -1;
    if (openParen > 0 && closeParen > openParen) {
      type = prefix.slice(0, openParen).toLowerCase();
      scope = prefix.slice(openParen + 1, closeParen).trim();
    } else if (/^[a-z]+$/i.test(prefix)) {
      type = prefix.toLowerCase();
    }
    if (type) {
      description = cleanSubject.slice(colonIdx + 1).trim();
    }
  }

  if (type === 'chore' && scope.toLowerCase() === 'release') {
    return { category: 'ignore', scope, description, prNumber };
  }

  const lowerScope = scope.toLowerCase();
  const lowerDesc = description.toLowerCase();
  if (breaking) return { category: 'breaking', scope, description, prNumber };
  if (lowerScope.includes('security') || lowerDesc.includes('codeql') || lowerDesc.includes('vulnerability') || lowerDesc.includes('cve-')) {
    return { category: 'security', scope, description, prNumber };
  }
  if (type === 'feat') return { category: 'features', scope, description, prNumber };
  if (type === 'polish' || type === 'perf' || type === 'refactor') {
    return { category: 'improvements', scope, description, prNumber };
  }
  if (type === 'fix') return { category: 'fixes', scope, description, prNumber };
  return { category: 'maintenance', scope, description, prNumber };
}

const SECTION_LABELS = {
  en: {
    breaking: 'Breaking Changes',
    features: 'Features',
    improvements: 'Improvements & UI Polish',
    fixes: 'Bug Fixes',
    security: 'Security',
    maintenance: 'Documentation & Maintenance',
    upgradeTitle: 'Upgrade Notes',
    upgradeMajor: 'Review protocol, configuration, and storage migration steps before upgrading to this major release.',
    upgradeMinor: 'Milestone minor release introducing major new capabilities while preserving backward compatibility.',
    upgradePatch: 'Backward-compatible weekly release. Replace the release archive and restart the service; retain the previous directory for instant rollback.',
    fullChangelog: 'Full Changelog',
    noChanges: 'Maintenance release with no user-facing changes recorded.',
  },
  'zh-CN': {
    breaking: '破坏性变更',
    features: '新增功能',
    improvements: '优化与体验改进',
    fixes: '问题修复',
    security: '安全加固',
    maintenance: '文档与维护',
    upgradeTitle: '升级说明',
    upgradeMajor: '大版本换代升级前请仔细检查协议、配置与数据迁移说明，并先完成备份。',
    upgradeMinor: '重要阶段性功能版本（Minor），包含大特性更新并保持向下兼容，升级前建议确认配置变更说明。',
    upgradePatch: '向下兼容的周度发布版本，支持直接替换为最新 Release 包并重启服务，保留旧版本目录以便一键回滚。',
    fullChangelog: '完整提交对比',
    noChanges: '维护性发布，无新增面向用户的变更条目。',
  },
};

export function renderChangelogSection({
  version,
  date,
  previousTag,
  commits,
  locale = 'en',
  repoUrl = DEFAULT_REPO_URL,
  bump = 'patch',
}) {
  const labels = SECTION_LABELS[locale] ?? SECTION_LABELS.en;
  const parsed = parseSemver(version);
  if (!parsed) throw new Error(`Invalid release version: ${version}`);

  const grouped = {
    breaking: [],
    features: [],
    improvements: [],
    fixes: [],
    security: [],
    maintenance: [],
  };

  for (const commit of commits) {
    const info = classifyCommit(commit.subject, commit.body);
    if (info.category === 'ignore') continue;
    const scopePrefix = info.scope ? `**${info.scope}**: ` : '';
    const shortSha = String(commit.sha ?? '').slice(0, 7);
    const shaSuffix = shortSha ? ` (\`${shortSha}\`)` : '';
    grouped[info.category].push(`- ${scopePrefix}${info.description}${shaSuffix}`);
  }

  const lines = [`## [${parsed.normalized}] - ${date}`];
  const upgradeNote = bump === 'major'
    ? labels.upgradeMajor
    : bump === 'minor'
      ? labels.upgradeMinor
      : labels.upgradePatch;
  lines.push('', `### ${labels.upgradeTitle}`, '', `- ${upgradeNote}`);

  let totalEntries = 0;
  for (const key of ['breaking', 'features', 'improvements', 'fixes', 'security', 'maintenance']) {
    if (grouped[key].length === 0) continue;
    totalEntries += grouped[key].length;
    lines.push('', `### ${labels[key]}`, '', ...grouped[key]);
  }

  if (totalEntries === 0) {
    lines.push('', `- ${labels.noChanges}`);
  }

  if (previousTag) {
    lines.push('', `**${labels.fullChangelog}**: [${previousTag}...${parsed.tag}](${repoUrl}/compare/${previousTag}...${parsed.tag})`);
  }

  return `${lines.join('\n')}\n`;
}

export function insertChangelogEntry(existingMarkdown, sectionMarkdown, version) {
  const parsed = parseSemver(version);
  if (!parsed) throw new Error(`Invalid release version: ${version}`);
  const normalized = existingMarkdown.replace(/\r\n/g, '\n');
  const versionHeading = `## [${parsed.normalized}] - `;

  // Replace existing section for the same version if re-running release:prepare idempotently.
  const existingStart = normalized.indexOf(versionHeading);
  let base = normalized;
  if (existingStart !== -1) {
    const afterStart = normalized.indexOf('\n## [', existingStart + versionHeading.length);
    base = afterStart !== -1
      ? `${normalized.slice(0, existingStart)}${normalized.slice(afterStart + 1)}`
      : normalized.slice(0, existingStart).trimEnd() + '\n';
  }

  const unreleasedHeading = '## [Unreleased]';
  const unreleasedIdx = base.indexOf(unreleasedHeading);
  if (unreleasedIdx === -1) {
    return `${base.trimEnd()}\n\n${sectionMarkdown.trimEnd()}\n`;
  }

  const nextHeadingIdx = base.indexOf('\n## [', unreleasedIdx + unreleasedHeading.length);
  if (nextHeadingIdx === -1) {
    return `${base.trimEnd()}\n\n${sectionMarkdown.trimEnd()}\n`;
  }

  const before = base.slice(0, nextHeadingIdx).trimEnd();
  const after = base.slice(nextHeadingIdx + 1);
  return `${before}\n\n${sectionMarkdown.trimEnd()}\n\n${after}`;
}

export function extractChangelogSection(markdown, version) {
  const parsed = parseSemver(version);
  if (!parsed) throw new Error(`Invalid release version: ${version}`);
  const normalized = markdown.replace(/\r\n/g, '\n');
  const heading = `## [${parsed.normalized}] - `;
  const start = normalized.indexOf(heading);
  if (start === -1) return null;
  const next = normalized.indexOf('\n## [', start + heading.length);
  return (next === -1 ? normalized.slice(start) : normalized.slice(start, next)).trim();
}

export function readCurrentVersion(root = defaultRoot) {
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const parsed = parseSemver(rootPkg.version);
  if (!parsed) throw new Error(`Invalid version in package.json: ${rootPkg.version}`);
  return parsed.normalized;
}

export function syncAllVersionFiles(root, targetVersion) {
  const parsed = parseSemver(targetVersion);
  if (!parsed) throw new Error(`Invalid target version: ${targetVersion}`);
  const changed = [];

  for (const rel of VERSION_MANIFEST_FILES) {
    const full = join(root, rel);
    if (!existsSync(full)) continue;
    const raw = readFileSync(full, 'utf8');
    const updated = raw.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${parsed.normalized}$3`);
    if (updated !== raw) {
      writeFileSync(full, updated, 'utf8');
      changed.push(rel);
    }
  }

  const protoPath = join(root, PROTOCOL_FILE);
  if (existsSync(protoPath)) {
    const raw = readFileSync(protoPath, 'utf8');
    const updated = raw.replace(
      /(export const AGENTOPSDECK_VERSION\s*=\s*')([^']+)(')/,
      `$1${parsed.normalized}$3`,
    );
    if (updated !== raw) {
      writeFileSync(protoPath, updated, 'utf8');
      changed.push(PROTOCOL_FILE);
    }
  }

  const openApiPath = join(root, OPENAPI_FILE);
  if (existsSync(openApiPath)) {
    const raw = readFileSync(openApiPath, 'utf8');
    const updated = raw.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${parsed.normalized}$3`);
    if (updated !== raw) {
      writeFileSync(openApiPath, updated, 'utf8');
      changed.push(OPENAPI_FILE);
    }
  }
  return changed;
}

function gitExec(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Latest release tag reachable from HEAD. Stable changelogs never anchor on preview/rc tags. */
export function latestReleaseTag(root = defaultRoot, { includePrerelease = false, exclude } = {}) {
  const raw = gitExec(root, ['tag', '--merged', 'HEAD', '--list', 'v*']);
  const tags = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(isValidReleaseTag)
    .filter(tag => tag !== exclude)
    .filter(tag => includePrerelease || !isPreviewReleaseTag(tag))
    .sort((a, b) => compareSemver(a, b));
  return tags.at(-1);
}

export function collectCommitsSince(root, previousTag) {
  const range = previousTag ? `${previousTag}..HEAD` : 'HEAD';
  const raw = gitExec(root, ['log', range, '--format=%H%x1f%s%x1f%b%x1e']);
  if (!raw) return [];
  return raw
    .split('\x1e')
    .map(record => record.trim())
    .filter(Boolean)
    .map(record => {
      const [sha = '', subject = '', body = ''] = record.split('\x1f');
      return { sha: sha.trim(), subject: subject.trim(), body: body.trim() };
    });
}

function defaultChangelogHeader(locale) {
  if (locale === 'zh-CN') {
    return [
      '# 更新日志',
      '',
      '**简体中文 · [English](CHANGELOG.md)**',
      '',
      '本文件记录 AgentOpsDeck 遵循周度发布列车（[版本发布规范](docs/release-process.zh-CN.md)）的全部重要变更。',
      '',
      '## [Unreleased]',
      '',
    ].join('\n');
  }
  return [
    '# Changelog',
    '',
    '**English · [简体中文](CHANGELOG.zh-CN.md)**',
    '',
    'All notable changes to AgentOpsDeck are documented in this file following the weekly release train ([Release Process](docs/release-process.md)).',
    '',
    '## [Unreleased]',
    '',
  ].join('\n');
}

export function prepareRelease({
  root = defaultRoot,
  bump = 'patch',
  explicitVersion,
  date = new Date().toISOString().slice(0, 10),
  dryRun = false,
  allowEmpty = false,
  syncReview = true,
  writeNotesPath,
}) {
  const currentVersion = readCurrentVersion(root);
  const previousTag = latestReleaseTag(root);
  const target = explicitVersion ? parseSemver(explicitVersion) : bumpSemver(currentVersion, bump);
  if (!target) throw new Error(`Invalid target version: ${explicitVersion}`);
  if (compareSemver(target.normalized, currentVersion) <= 0 && !explicitVersion) {
    throw new Error(`Target version ${target.normalized} must be greater than current ${currentVersion}`);
  }

  const commits = collectCommitsSince(root, previousTag);
  const meaningful = commits.filter(c => classifyCommit(c.subject, c.body).category !== 'ignore');
  if (meaningful.length === 0 && !allowEmpty) {
    return {
      skipped: true,
      reason: 'no_changes_since_last_tag',
      currentVersion,
      previousTag: previousTag ?? null,
      targetVersion: target.normalized,
      tag: target.tag,
      commitCount: 0,
    };
  }

  const enSection = renderChangelogSection({
    version: target.normalized,
    date,
    previousTag,
    commits,
    locale: 'en',
    bump: explicitVersion ? bump : bump,
  });
  const zhSection = renderChangelogSection({
    version: target.normalized,
    date,
    previousTag,
    commits,
    locale: 'zh-CN',
    bump: explicitVersion ? bump : bump,
  });

  const changedFiles = [];
  if (!dryRun) {
    changedFiles.push(...syncAllVersionFiles(root, target.normalized));
    for (const [rel, locale, section] of [
      ['CHANGELOG.md', 'en', enSection],
      ['CHANGELOG.zh-CN.md', 'zh-CN', zhSection],
    ]) {
      const filePath = join(root, rel);
      const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : defaultChangelogHeader(locale);
      const nextContent = insertChangelogEntry(existing, section, target.normalized);
      if (nextContent !== existing) {
        writeFileSync(filePath, nextContent, 'utf8');
        changedFiles.push(rel);
      }
    }
    if (syncReview) {
      const ledgerPath = join(root, 'docs/review/file-review.json');
      if (existsSync(ledgerPath)) {
        const report = JSON.parse(readFileSync(ledgerPath, 'utf8'));
        const inventory = reviewInventory(root);
        const { next, stats } = syncReviewLedger(report, inventory);
        if (stats.added || stats.updated || stats.removed) {
          writeFileSync(ledgerPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
          changedFiles.push('docs/review/file-review.json');
        }
      }
    }
  }

  const combinedNotes = `${enSection.trim()}\n\n---\n\n${zhSection.trim()}\n`;
  if (writeNotesPath) {
    mkdirSync(dirname(resolve(writeNotesPath)), { recursive: true });
    writeFileSync(resolve(writeNotesPath), combinedNotes, 'utf8');
  }

  return {
    skipped: false,
    dryRun,
    previousVersion: currentVersion,
    previousTag: previousTag ?? null,
    version: target.normalized,
    tag: target.tag,
    bump,
    date,
    commitCount: meaningful.length,
    changedFiles,
    notes: combinedNotes,
  };
}

export function buildReleaseNotes({ root = defaultRoot, version }) {
  const resolved = parseSemver(version || readCurrentVersion(root));
  if (!resolved) throw new Error(`Invalid version: ${version}`);
  const enPath = join(root, 'CHANGELOG.md');
  const zhPath = join(root, 'CHANGELOG.zh-CN.md');
  const enSection = existsSync(enPath) ? extractChangelogSection(readFileSync(enPath, 'utf8'), resolved.normalized) : null;
  const zhSection = existsSync(zhPath) ? extractChangelogSection(readFileSync(zhPath, 'utf8'), resolved.normalized) : null;
  if (!enSection && !zhSection) {
    throw new Error(`No changelog entry found for version ${resolved.normalized}`);
  }
  return [enSection, zhSection].filter(Boolean).join('\n\n---\n\n') + '\n';
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export async function packRelease({ root = defaultRoot, outDir, version }) {
  if (!outDir) throw new Error('Provide --out-dir /path/to/output');
  const resolvedVersion = parseSemver(version || readCurrentVersion(root));
  if (!resolvedVersion) throw new Error(`Invalid version: ${version}`);

  const absoluteOut = resolve(outDir);
  mkdirSync(absoluteOut, { recursive: true });

  const stagingParent = mkdtempSync(join(tmpdir(), 'aod-release-pack-'));
  const releaseFolderName = `agentopsdeck-${resolvedVersion.tag}`;
  const stagedDir = join(stagingParent, releaseFolderName);
  try {
    const staged = await stageCandidateRelease({ root, destination: stagedDir });
    const verified = await verifyCandidateRelease(staged.destination);

    const portableName = `agentopsdeck-${resolvedVersion.tag}-linux-portable.tar.gz`;
    const webDistName = `agentopsdeck-${resolvedVersion.tag}-web-dist.tar.gz`;
    const portablePath = join(absoluteOut, portableName);
    const webDistPath = join(absoluteOut, webDistName);

    execFileSync('tar', ['-czf', portablePath, '-C', stagingParent, releaseFolderName], { stdio: 'inherit' });
    execFileSync('tar', ['-czf', webDistPath, '-C', join(stagedDir, 'apps/web'), 'dist'], { stdio: 'inherit' });

    let revision = 'unknown';
    try { revision = gitExec(root, ['rev-parse', 'HEAD']); } catch { /* archive */ }
    const builtAt = new Date();
    const manifestName = 'release-manifest.json';
    const manifestPath = join(absoluteOut, manifestName);

    const artifacts = [portableName, webDistName].map(name => {
      const full = join(absoluteOut, name);
      return { name, bytes: statSync(full).size, sha256: sha256File(full) };
    });

    const releaseManifest = {
      format: 1,
      product: 'AgentOpsDeck',
      version: resolvedVersion.normalized,
      tag: resolvedVersion.tag,
      revision,
      buildNumber: formatBuildNumber(builtAt),
      builtAt: builtAt.toISOString(),
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      packages: staged.packages,
      files: verified.files,
      candidateManifestSha256: verified.manifestSha256,
      artifacts,
    };
    writeFileSync(manifestPath, `${JSON.stringify(releaseManifest, null, 2)}\n`, 'utf8');

    const checksumLines = [
      ...artifacts.map(item => `${item.sha256}  ${item.name}`),
      `${sha256File(manifestPath)}  ${manifestName}`,
    ];
    writeFileSync(join(absoluteOut, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`, 'utf8');

    return releaseManifest;
  } finally {
    rmSync(stagingParent, { recursive: true, force: true });
  }
}

export function tagRelease({ root = defaultRoot, version, push = false, dryRun = false }) {
  const resolved = parseSemver(version || readCurrentVersion(root));
  if (!resolved) throw new Error(`Invalid version: ${version}`);

  const branch = gitExec(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') throw new Error(`Release tags must be created on 'main' (current branch: ${branch})`);

  const dirty = gitExec(root, ['status', '--porcelain']);
  if (dirty) throw new Error('Working tree must be clean before creating a release tag');

  for (const rel of VERSION_MANIFEST_FILES) {
    const manifestVersion = JSON.parse(readFileSync(join(root, rel), 'utf8')).version;
    if (manifestVersion !== resolved.normalized) {
      throw new Error(`Version mismatch in ${rel}: expected ${resolved.normalized}, found ${manifestVersion}`);
    }
  }
  const protoText = readFileSync(join(root, PROTOCOL_FILE), 'utf8');
  const protoMatch = /AGENTOPSDECK_VERSION\s*=\s*'([^']+)'/.exec(protoText);
  if (!protoMatch || protoMatch[1] !== resolved.normalized) {
    throw new Error(`Version mismatch in ${PROTOCOL_FILE}`);
  }

  const openApiPath = join(root, OPENAPI_FILE);
  if (existsSync(openApiPath)) {
    const openApiVersion = JSON.parse(readFileSync(openApiPath, 'utf8'))?.info?.version;
    if (openApiVersion !== resolved.normalized) {
      throw new Error(`Version mismatch in ${OPENAPI_FILE}: expected ${resolved.normalized}, found ${openApiVersion}`);
    }
  }

  const existing = gitExec(root, ['tag', '--list', resolved.tag]);
  if (existing) throw new Error(`Tag ${resolved.tag} already exists`);

  if (!dryRun) {
    gitExec(root, ['tag', '-a', resolved.tag, '-m', `Release ${resolved.tag}`]);
    if (push) {
      gitExec(root, ['push', 'origin', resolved.tag]);
    }
  }
  return { tag: resolved.tag, version: resolved.normalized, branch, pushed: push && !dryRun, dryRun };
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command, flags };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (command === 'prepare') {
    const result = prepareRelease({
      bump: typeof flags.bump === 'string' ? flags.bump : 'patch',
      explicitVersion: typeof flags.version === 'string' ? flags.version : undefined,
      date: typeof flags.date === 'string' ? flags.date : new Date().toISOString().slice(0, 10),
      dryRun: Boolean(flags['dry-run']),
      allowEmpty: Boolean(flags['allow-empty']),
      syncReview: flags['no-sync-review'] ? false : true,
      writeNotesPath: typeof flags['write-notes'] === 'string' ? flags['write-notes'] : undefined,
    });
    const { notes: _omit, ...summary } = result;
    console.log(JSON.stringify(summary, null, 2));
  } else if (command === 'notes') {
    const notes = buildReleaseNotes({
      version: typeof flags.version === 'string' ? flags.version : undefined,
    });
    if (typeof flags.out === 'string') {
      mkdirSync(dirname(resolve(flags.out)), { recursive: true });
      writeFileSync(resolve(flags.out), notes, 'utf8');
    } else {
      process.stdout.write(notes);
    }
  } else if (command === 'pack') {
    const manifest = await packRelease({
      outDir: typeof flags['out-dir'] === 'string' ? flags['out-dir'] : undefined,
      version: typeof flags.version === 'string' ? flags.version : undefined,
    });
    console.log(JSON.stringify(manifest, null, 2));
  } else if (command === 'tag') {
    const result = tagRelease({
      version: typeof flags.version === 'string' ? flags.version : undefined,
      push: Boolean(flags.push),
      dryRun: Boolean(flags['dry-run']),
    });
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.error('Usage: node scripts/release.mjs <prepare|notes|pack|tag> [--bump minor|patch|major|rc] [--version X.Y.Z] [--out-dir DIR] [--dry-run]');
    process.exitCode = 1;
  }
}
