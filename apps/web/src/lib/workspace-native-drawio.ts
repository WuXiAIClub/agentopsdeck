import { NATIVE_DRAWIO_MAX_BODY_BYTES, nativeDrawioContent, nativeDrawioEditorUrl, nativeDrawioEnvelope, validNativeDrawioWrite,
  type NativeDrawioContent, type NativeDrawioDocument, type NativeDrawioWrite } from '@agentopsdeck/shared';
export const nativeDrawioDraftKey = (scope: string, id: string) => `agentopsdeck.native-drawio-draft.v1:${JSON.stringify([scope, id])}`;
export const nativeDrawioEqual = (a: NativeDrawioContent, b: NativeDrawioContent) => a.title === b.title && a.xml === b.xml;
export function parseNativeDrawioDraft(raw: string | null): NativeDrawioWrite | undefined {
  if (!raw || raw.length > NATIVE_DRAWIO_MAX_BODY_BYTES) return undefined;
  try { const v: unknown = JSON.parse(raw); return validNativeDrawioWrite(v, true) ? v : undefined; } catch { return undefined; }
}
export function reconcileNativeDrawio(remote: NativeDrawioDocument, local: NativeDrawioWrite | undefined, mutationId: string) {
  const dirty = !!local && !nativeDrawioEqual(remote, local);
  return { draft: dirty ? local : { ...nativeDrawioContent(remote), revision: remote.revision, mutationId }, conflict: dirty && local.revision !== remote.revision };
}
export function isolatedDrawioUrl(raw: string | null | undefined, hubOrigin: string) {
  const configured = nativeDrawioEditorUrl(raw ?? undefined);
  if (!configured || new URL(configured).origin === hubOrigin) return undefined;
  const url = new URL(configured);
  for (const [key, value] of Object.entries({ embed: '1', proto: 'json', spin: '1', offline: '1', noExitBtn: '1', libraries: '0' })) url.searchParams.set(key, value);
  return url;
}
export type NativeDrawioEvent = { event: 'init' } | { event: 'load' } | { event: 'save' | 'autosave'; xml: string };
export function readNativeDrawioEvent(data: unknown): NativeDrawioEvent | undefined {
  // draw.io JSON protocol uses strings. Check the budget BEFORE parsing attacker-controlled data.
  if (typeof data !== 'string' || data.length > NATIVE_DRAWIO_MAX_BODY_BYTES) return undefined;
  try {
    const v: unknown = JSON.parse(data);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    const e = v as Record<string, unknown>;
    if (e.event === 'init' || e.event === 'load') return { event: e.event };
    if ((e.event === 'save' || e.event === 'autosave') && nativeDrawioEnvelope(e.xml)) return { event: e.event, xml: e.xml };
  } catch { /* Ignore malformed/spoofed events without surfacing their contents. */ }
  return undefined;
}
/** Pure structural XML validator; never parses or mounts returned XML in the Hub DOM. */
export function validateNativeDrawioXml(xml: string) {
  if (!nativeDrawioEnvelope(xml)) return false;
  let i = 0;
  const len = xml.length;
  while (i < len && /\s/.test(xml[i]!)) i += 1;
  if (xml.startsWith('<?xml', i)) {
    const endPi = xml.indexOf('?>', i + 5);
    if (endPi === -1) return false;
    i = endPi + 2;
  }
  const stack: Array<{ tag: string; childCount: number; firstChildTag: string | undefined }> = [];
  let rootSeen = false;
  let diagramCount = 0;
  let elementCount = 0;

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      if (xml.slice(i).trim()) return false;
      break;
    }
    if (lt > i) {
      const text = xml.slice(i, lt);
      if (text.trim()) {
        const parent = stack[stack.length - 1];
        if (!parent || parent.tag === 'mxfile' || parent.tag === 'diagram') return false;
      }
      i = lt;
    }
    if (xml[i + 1] === '!' || xml[i + 1] === '?') return false;

    if (xml[i + 1] === '/') {
      const gt = xml.indexOf('>', i + 2);
      if (gt === -1) return false;
      const closeTag = xml.slice(i + 2, gt).trim();
      const top = stack.pop();
      if (!top || top.tag !== closeTag) return false;
      if (top.tag === 'diagram' && (top.childCount !== 1 || top.firstChildTag !== 'mxGraphModel')) return false;
      if (top.tag === 'mxfile' && (diagramCount < 1 || diagramCount > 32)) return false;
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag
    let pos = i + 1;
    const nameStart = pos;
    while (pos < len && /[A-Za-z0-9_.:-]/.test(xml[pos]!)) pos += 1;
    const tag = xml.slice(nameStart, pos);
    if (!tag || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(tag)) return false;

    let quote: string | null = null;
    let sawXmlns = false;
    let attrStart = -1;
    while (pos < len) {
      const ch = xml[pos]!;
      if (quote) {
        if (ch === quote) quote = null;
        pos += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        if (attrStart !== -1) {
          const attrName = xml.slice(attrStart, pos).replace(/\s*=\s*$/, '').trim();
          if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) sawXmlns = true;
          attrStart = -1;
        }
        quote = ch;
        pos += 1;
        continue;
      }
      if (ch === '>') break;
      if (ch === '<') return false;
      if (/\s/.test(ch)) {
        attrStart = -1;
      } else if (attrStart === -1 && ch !== '/') {
        attrStart = pos;
      }
      pos += 1;
    }
    if (quote || pos >= len || xml[pos] !== '>') return false;
    const selfClosing = xml[pos - 1] === '/';

    if (stack.length === 0) {
      if (rootSeen || tag !== 'mxfile' || sawXmlns) return false;
      rootSeen = true;
    } else {
      const parent = stack[stack.length - 1]!;
      parent.childCount += 1;
      if (parent.childCount === 1) parent.firstChildTag = tag;
      if (parent.tag === 'mxfile') {
        if (tag !== 'diagram') return false;
        diagramCount += 1;
        if (diagramCount > 32) return false;
      } else if (parent.tag === 'diagram') {
        if (parent.childCount > 1 || tag !== 'mxGraphModel') return false;
      }
    }

    elementCount += 1;
    const depth = stack.length;
    if (elementCount > 50_000 || depth > 64) return false;

    if (selfClosing) {
      if (tag === 'mxfile' || tag === 'diagram') return false;
    } else {
      stack.push({ tag, childCount: 0, firstChildTag: undefined });
    }
    i = pos + 1;
  }

  return rootSeen && stack.length === 0 && diagramCount >= 1 && diagramCount <= 32;
}
