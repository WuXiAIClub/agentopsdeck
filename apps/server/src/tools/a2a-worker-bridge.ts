import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname, isAbsolute, join, normalize, parse, posix, win32 } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertWindowsPrivatePath, canonicalPrivatePath } from '../connector/windows-private-worker.js';
import {
  a2aToolNames,
  a2aToolSpecs,
  validA2AToolInput,
  validA2AToolName,
  type A2AToolName,
} from './a2a-tool-specs.js';

export const A2A_TOKEN_RE = /^aod_a2a_[A-Za-z0-9_-]{43}$/;
export const A2A_LOOPBACK_PATH = '/api/workspace-agent/v1/a2a';

export type A2ARuntime = 'claude-code' | 'ghcp' | 'codex' | 'antigravity';

export type A2AToolCredential = {
  endpoint: string;
  token: string;
  authorityEpoch: number;
  parentHubSessionId: string;
  expiresAt: number;
};

export type A2ALeaseFileDocument = {
  runtime: A2ARuntime;
  sessionId: string;
  credential: A2AToolCredential;
};

export type WorkerA2ATools = NonNullable<Awaited<ReturnType<typeof loadWorkerA2ATools>>>;

const A2A_RUNTIMES: readonly A2ARuntime[] = ['claude-code', 'ghcp', 'codex', 'antigravity'];
const MAX_LEASE_FILE_BYTES = 8192;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_CONCURRENCY = 4;
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const denied = () => new Error('Private A2A tool binding unavailable');

const overlaps = (a: string, b: string, platform: NodeJS.Platform = process.platform) => {
  const path = platform === 'win32' ? win32 : posix;
  const left = platform === 'win32' ? path.normalize(a).toLowerCase() : a;
  const right = platform === 'win32' ? path.normalize(b).toLowerCase() : b;
  const within = (root: string, target: string) => {
    const r = path.relative(root, target);
    return !r || (!path.isAbsolute(r) && r !== '..' && !r.startsWith(`..${path.sep}`));
  };
  return within(left, right) || within(right, left);
};

export function a2aToolsDirectory(
  value: string | undefined,
  forbidden: string[],
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (value === undefined) return;
  const path = platform === 'win32' ? win32 : { isAbsolute, normalize, parse };
  if (!value || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw denied();
  const normalized = path.normalize(value);
  if (
    (platform !== 'win32' ? normalized !== value : /(^|[\\/])\.\.([\\/]|$)/.test(value))
    || normalized === path.parse(normalized).root
    || forbidden.some(item => overlaps(normalized, item, platform))
  ) {
    throw denied();
  }
  return normalized;
}

export function isLoopbackA2AEndpoint(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || /[\x00-\x1f\x7f]/.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  if (url.username || url.password || url.search || url.hash) return false;
  const host = url.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== '::1' && host !== '[::1]' && host !== 'localhost') return false;
  if (url.pathname !== A2A_LOOPBACK_PATH) return false;
  return true;
}

export function validA2AToolCredential(value: unknown): value is A2AToolCredential {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (keys.length !== 5) return false;
  if (!isLoopbackA2AEndpoint(v.endpoint)) return false;
  if (typeof v.token !== 'string' || !A2A_TOKEN_RE.test(v.token)) return false;
  if (typeof v.authorityEpoch !== 'number' || !Number.isInteger(v.authorityEpoch) || v.authorityEpoch < 0) return false;
  if (typeof v.parentHubSessionId !== 'string' || !SESSION_ID_RE.test(v.parentHubSessionId)) return false;
  if (typeof v.expiresAt !== 'number' || !Number.isFinite(v.expiresAt) || v.expiresAt <= 0) return false;
  return true;
}

function validLeaseDocument(value: unknown): value is A2ALeaseFileDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (keys.length !== 3) return false;
  if (typeof v.runtime !== 'string' || !A2A_RUNTIMES.some(r => r === v.runtime)) return false;
  if (typeof v.sessionId !== 'string' || !SESSION_ID_RE.test(v.sessionId)) return false;
  return validA2AToolCredential(v.credential);
}

export async function writeA2ALeaseFile(directory: string, doc: A2ALeaseFileDocument): Promise<string> {
  if (!validLeaseDocument(doc)) throw denied();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const targetPath = join(directory, `a2a-${doc.runtime}-${doc.sessionId}.json`);
  const tmpPath = join(directory, `.a2a-${doc.runtime}-${doc.sessionId}.${randomUUID()}.tmp`);
  const payload = JSON.stringify(doc);
  if (Buffer.byteLength(payload, 'utf8') > MAX_LEASE_FILE_BYTES) throw denied();
  await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
  return targetPath;
}

export async function removeA2ALeaseFile(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function readBoundedJson(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
      throw new Error('A2A response exceeded size limit');
    }
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('A2A response must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('A2A response exceeded size limit');
    }
    chunks.push(value);
  }

  const bytes = Buffer.concat(chunks, total);
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('A2A response must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export async function executeA2AToolHttp(
  tool: A2AToolName,
  input: unknown,
  credential: A2AToolCredential,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
  toolCallId?: string,
): Promise<Record<string, unknown>> {
  if (!validA2AToolName(tool) || !validA2AToolInput(tool, input)) {
    return { error: 'Invalid A2A tool input' };
  }
  if (!validA2AToolCredential(credential)) {
    throw denied();
  }
  const body = JSON.stringify({
    tool,
    input,
    parentHubSessionId: credential.parentHubSessionId,
    ...(toolCallId ? { toolCallId } : {}),
  });

  const init: RequestInit = {
    method: 'POST',
    headers: {
      authorization: `Bearer ${credential.token}`,
      'x-aod-authority-epoch': String(credential.authorityEpoch),
      'content-type': 'application/json',
    },
    body,
    ...(signal ? { signal } : {}),
  };

  let response: Response;
  try {
    response = await fetcher(credential.endpoint, init);
  } catch {
    throw new Error('A2A loopback request failed');
  }

  let payload: Record<string, unknown>;
  try {
    payload = await readBoundedJson(response);
  } catch {
    throw new Error(`A2A loopback returned invalid response (status ${response.status})`);
  }

  if (!response.ok) {
    return {
      error: typeof payload.error === 'string' ? payload.error : `A2A request failed (${response.status})`,
      status: response.status,
    };
  }
  return payload;
}

function assertPrivatePath(value: Stats, path: string, mode: number, owner: number | undefined): void {
  if (!canonicalPrivatePath(path) || value.isSymbolicLink()) throw denied();
  if (process.platform === 'win32') {
    assertWindowsPrivatePath(path);
  } else if (value.uid !== owner || (value.mode & 0o777) !== mode) {
    throw denied();
  }
}

async function createA2ABridge(
  rootDir: string,
  leaseFilePath: string,
  expectedRuntime: A2ARuntime | undefined,
  expectedSessionId: string | undefined,
  active: () => boolean | Promise<boolean>,
  fetcher: typeof fetch,
) {
  const owner = process.getuid?.();
  if (process.platform !== 'win32' && owner === undefined) throw denied();

  const inspectRoot = async () => {
    try {
      const value = await lstat(rootDir);
      if (!value.isDirectory()) throw denied();
      assertPrivatePath(value, rootDir, 0o700, owner);
      return value;
    } catch {
      throw denied();
    }
  };

  const root = await inspectRoot();

  const read = async (): Promise<A2AToolCredential | undefined> => {
    const currentRoot = await inspectRoot();
    if (root.ino !== currentRoot.ino || root.dev !== currentRoot.dev) throw denied();
    let file;
    let pathInfo: Stats;
    try {
      pathInfo = await lstat(leaseFilePath);
      assertPrivatePath(pathInfo, leaseFilePath, 0o600, owner);
      file = await open(leaseFilePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw denied();
    }
    try {
      const info = await file.stat();
      if (
        !info.isFile()
        || info.dev !== pathInfo.dev
        || info.ino !== pathInfo.ino
        || info.nlink !== 1
        || info.size > MAX_LEASE_FILE_BYTES
      ) {
        throw denied();
      }
      assertPrivatePath(info, leaseFilePath, 0o600, owner);
      const bytes = Buffer.alloc(MAX_LEASE_FILE_BYTES + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > MAX_LEASE_FILE_BYTES) throw denied();
      const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)));
      if (!validLeaseDocument(parsed)) throw denied();
      if (expectedRuntime !== undefined && parsed.runtime !== expectedRuntime) throw denied();
      if (expectedSessionId !== undefined && parsed.sessionId !== expectedSessionId) throw denied();
      return parsed.credential;
    } catch {
      throw denied();
    } finally {
      await file.close();
    }
  };

  const credential = await read();
  if (!credential) return;

  const controller = new AbortController();
  let inFlight = 0;

  const authorized = async () => {
    if (controller.signal.aborted) return false;
    if (Date.now() >= credential.expiresAt) return false;
    try {
      return (await active()) === true && !controller.signal.aborted;
    } catch {
      return false;
    }
  };

  const current = async () => {
    if (!(await authorized())) return false;
    let next: A2AToolCredential | undefined;
    try {
      next = await read();
    } catch {
      return false;
    }
    return (
      !!next
      && next.endpoint === credential.endpoint
      && next.token === credential.token
      && next.authorityEpoch === credential.authorityEpoch
      && next.parentHubSessionId === credential.parentHubSessionId
      && next.expiresAt === credential.expiresAt
      && (await authorized())
    );
  };

  return {
    leaseFilePath,
    close: () => controller.abort(),
    async invoke(
      name: string,
      input: unknown,
      signal?: AbortSignal,
      toolCallId?: string,
    ): Promise<Record<string, unknown>> {
      if (!validA2AToolName(name)) return { error: 'Unknown A2A tool' };
      if (!validA2AToolInput(name, input)) return { error: 'Invalid A2A tool input' };
      if (inFlight >= MAX_CONCURRENCY) {
        return { error: 'Too many concurrent A2A operations', status: 429 };
      }
      inFlight += 1;
      let submitted = false;
      try {
        if (signal?.aborted || !(await current())) {
          return { error: 'Private A2A grant unavailable or expired' };
        }
        submitted = true;
        const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
        const result = await executeA2AToolHttp(name, input, credential, fetcher, combinedSignal, toolCallId);
        if (!signal?.aborted && (await current())) return result;
      } catch {
        // Never expose a private path, token, or endpoint.
      } finally {
        inFlight -= 1;
      }
      return {
        error: submitted
          ? 'A2A access ended while request was in flight; outcome may be uncertain.'
          : 'Private A2A grant unavailable or expired',
        ...(submitted ? { uncertain: true } : {}),
      };
    },
  };
}

export async function loadWorkerA2ATools(
  directory: string | undefined,
  runtime: A2ARuntime,
  sessionId: string,
  active: () => boolean | Promise<boolean>,
  fetcher: typeof fetch = fetch,
) {
  if (!directory) return;
  if (!SESSION_ID_RE.test(sessionId)) throw denied();
  const leaseFilePath = join(directory, `a2a-${runtime}-${sessionId}.json`);
  return createA2ABridge(directory, leaseFilePath, runtime, sessionId, active, fetcher);
}

export async function loadWorkerA2AToolsFromLeaseFile(
  leaseFilePath: string,
  active: () => boolean | Promise<boolean>,
  fetcher: typeof fetch = fetch,
) {
  if (!leaseFilePath || !isAbsolute(leaseFilePath) || /[\x00-\x1f\x7f]/.test(leaseFilePath)) {
    throw denied();
  }
  const rootDir = dirname(leaseFilePath);
  return createA2ABridge(rootDir, leaseFilePath, undefined, undefined, active, fetcher);
}

export async function handleA2AMcpJsonRpcMessage(
  message: unknown,
  bridge: {
    invoke(name: string, input: unknown, signal?: AbortSignal, toolCallId?: string): Promise<Record<string, unknown>>;
  },
): Promise<Record<string, unknown> | undefined> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }
  const req = message as Record<string, unknown>;
  const id = req.id;
  const method = req.method;

  if (req.jsonrpc !== '2.0' || typeof method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  // Notifications have no id and require no response.
  if (id === undefined) return undefined;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agentopsdeck-a2a', version: '1.0.0' },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: a2aToolNames.map(name => ({
          name,
          description: a2aToolSpecs[name].description,
          inputSchema: a2aToolSpecs[name].inputSchema,
        })),
      },
    };
  }

  if (method === 'tools/call') {
    const params = req.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Invalid params' },
      };
    }
    const p = params as Record<string, unknown>;
    const name = p.name;
    const args = p.arguments ?? {};
    if (typeof name !== 'string' || !validA2AToolName(name)) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Unknown tool' },
      };
    }
    const result = await bridge.invoke(name, args, undefined, typeof id === 'string' ? id : undefined);
    const isError = typeof result.error === 'string';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        isError,
      },
    };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'Method not found' },
  };
}
