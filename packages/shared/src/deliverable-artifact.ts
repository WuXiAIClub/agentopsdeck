export type DeliverableArtifactReference = {
  href: string;
  path: string;
  name: string;
};

const DELIVERABLE_EXT_PATTERN = '(?:apk|aab|ipa|zip|tar\\.gz|tgz|tar\\.bz2|tar\\.xz|tar|gz|7z|dmg|pkg|exe|msi|deb|rpm|appimage|pdf|docx|xlsx|pptx|csv|epub|mp3|wav|mp4|mov|webm)';
const DELIVERABLE_EXT_RE = new RegExp(`\\.${DELIVERABLE_EXT_PATTERN}$`, 'i');
const FENCED_PATH_RE = new RegExp(
  `(?:^|[\\s"'=])((?:file://(?:localhost)?)?(?:/(?!/)[^\\s"'<>|;()=\\x00-\\x1f\\x7f]{1,4096}?|[A-Za-z]:[\\\\/][^\\s"'<>|;()=\\x00-\\x1f\\x7f]{1,4096}?)\\.${DELIVERABLE_EXT_PATTERN})(?=[\\s"'<>|;),]|$)`,
  'gim',
);
const MAX_DELIVERABLE_REFS = 16;

/** Parse an explicit absolute local path to a deliverable binary/document file. */
export function parseDeliverableArtifactPath(raw: string): DeliverableArtifactReference | undefined {
  if (!raw || raw.length > 4096 || /[\x00-\x1f\x7f]/.test(raw)) return undefined;
  let value: string;
  try { value = decodeURIComponent(raw.trim()); } catch { return undefined; }
  if (/^file:\/\//i.test(value)) {
    const local = value.replace(/^file:\/\/(?:localhost)?(?=\/)/i, '');
    if (local === value) return undefined;
    value = /^\/[A-Za-z]:[\\/]/.test(local) ? local.slice(1) : local;
  }
  if (!/^(?:\/(?!\/)|[A-Za-z]:[\\/])/.test(value) || /[?#\x00-\x1f\x7f]/.test(value)) return undefined;
  if (!DELIVERABLE_EXT_RE.test(value)) return undefined;
  const parts = value.split(/[\\/]/);
  if (parts.some(part => part === '..' || part === '.')) return undefined;
  const name = parts.at(-1);
  if (!name || name.length > 512) return undefined;
  return { href: raw.trim(), path: value, name };
}

/** Extract absolute deliverable artifact paths from assistant Markdown prose,
 * links, inline code, and shell commands inside fenced code blocks (candidate
 * only: never reads or exposes any file until the owner explicitly approves). */
export function deliverableArtifactReferences(text: string): DeliverableArtifactReference[] {
  const result: DeliverableArtifactReference[] = [];
  const seenPaths = new Set<string>();
  const bounded = text.slice(0, 256 * 1024);
  const add = (candidate: string | undefined) => {
    if (!candidate || result.length >= MAX_DELIVERABLE_REFS) return;
    const ref = parseDeliverableArtifactPath(candidate);
    if (!ref || seenPaths.has(ref.path)) return;
    seenPaths.add(ref.path);
    result.push(ref);
  };

  // 1. Explicit Markdown links: [APK](/abs/path/app.apk) or [APK](file:///abs/path/app.apk)
  const links = /(?<!!)\[[^\]\n]{1,500}\]\((?:<([^>\n]+)>|([^\s)]+))(?:\s+"[^"\n]*")?\)/g;
  for (const match of bounded.matchAll(links)) {
    add(match[1] ?? match[2]);
    if (result.length >= MAX_DELIVERABLE_REFS) return result;
  }

  // 2. Inline code spans: `/abs/path/app.apk`
  for (const match of bounded.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)) {
    add(match[1]);
    if (result.length >= MAX_DELIVERABLE_REFS) return result;
  }

  // 3. Absolute deliverable paths inside fenced code blocks (e.g. `adb install -r /path/to/app.apk`)
  const fenceRe = /^\s*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^\s*\1[^\n]*(?:\n|$)/gm;
  for (const fence of bounded.matchAll(fenceRe)) {
    const body = fence[2] ?? '';
    for (const match of body.matchAll(FENCED_PATH_RE)) {
      add(match[1]);
      if (result.length >= MAX_DELIVERABLE_REFS) return result;
    }
  }

  return result;
}
