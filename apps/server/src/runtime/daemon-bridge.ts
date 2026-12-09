import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';

export type RuntimeDaemonEndpoint =
  | { kind: 'unix'; socketPath: string }
  | { kind: 'pipe'; pipePath: string }
  | { kind: 'tcp'; host: string; port: number };

export type RuntimeDaemonStatus = {
  ok: true;
  runtime: string;
  pid: number;
  childPid?: number;
  childAlive: boolean;
  initialized: boolean;
  clientAttached: boolean;
  endpointKind: RuntimeDaemonEndpoint['kind'];
  bufferedNotifications: number;
  bufferedServerRequests: number;
  bufferedResponses: number;
  pendingClientFrames: number;
  uptimeMs: number;
};

const WINDOWS_NAMED_PIPE_RE = /^(\\\\\.\\pipe\\|\/\/\.\/pipe\/)[^\0\r\n]+$/;
const MAX_DAEMON_FRAME_CHARS = 32 * 1024 * 1024;
const MAX_PROBE_FRAME_CHARS = 64 * 1024;
const MAX_PENDING_INITIALIZE_IDS = 128;
const PRE_PROMOTION_IDLE_TIMEOUT_MS = 30_000;

export function isWindowsNamedPipePath(value: string): boolean {
  return WINDOWS_NAMED_PIPE_RE.test(value);
}

export function normalizeWindowsNamedPipePath(value: string): string {
  if (value.startsWith('//./pipe/')) {
    return `\\\\.\\pipe\\${value.slice('//./pipe/'.length).replace(/\//g, '\\')}`;
  }
  return value;
}

export function parseRuntimeDaemonEndpoint(
  rawSocket?: string,
  rawUrl?: string,
  envPrefix = 'AOD_CODEX_DAEMON',
): RuntimeDaemonEndpoint | undefined {
  const socketPath = rawSocket?.trim();
  if (socketPath) {
    if (socketPath.includes('\0')) {
      throw new Error(`${envPrefix}_SOCKET must be an absolute path without null bytes`);
    }
    if (isWindowsNamedPipePath(socketPath)) {
      return { kind: 'pipe', pipePath: normalizeWindowsNamedPipePath(socketPath) };
    }
    if (!path.isAbsolute(socketPath)) {
      throw new Error(`${envPrefix}_SOCKET must be an absolute path without null bytes`);
    }
    return { kind: 'unix', socketPath };
  }
  const urlText = rawUrl?.trim();
  if (!urlText) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(urlText);
  } catch {
    throw new Error(`${envPrefix}_URL must be a valid tcp://127.0.0.1:<port> URL`);
  }
  if (parsed.protocol !== 'tcp:') {
    throw new Error(`${envPrefix}_URL must use the tcp:// protocol`);
  }
  const host = parsed.hostname;
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    throw new Error(`${envPrefix}_URL must target loopback (127.0.0.1, ::1, or localhost)`);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${envPrefix}_URL must specify a valid port (1..65535)`);
  }
  return { kind: 'tcp', host: host === 'localhost' ? '127.0.0.1' : host, port };
}

export function formatRuntimeDaemonEndpoint(endpoint: RuntimeDaemonEndpoint): string {
  if (endpoint.kind === 'unix') return endpoint.socketPath;
  if (endpoint.kind === 'pipe') return endpoint.pipePath;
  return `tcp://${endpoint.host}:${endpoint.port}`;
}

export interface RuntimeDaemonClientHandle extends EventEmitter {
  readonly isDaemonClient: true;
  readonly pid: undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(): boolean;
  disconnect(): void;
}

function createEndpointConnection(endpoint: RuntimeDaemonEndpoint): net.Socket {
  if (endpoint.kind === 'unix') return net.createConnection({ path: endpoint.socketPath });
  if (endpoint.kind === 'pipe') return net.createConnection({ path: endpoint.pipePath });
  return net.createConnection({ host: endpoint.host, port: endpoint.port });
}

export function connectRuntimeDaemon(
  endpoint: RuntimeDaemonEndpoint,
  connectTimeoutMs = 5_000,
  runtimeLabel = 'Runtime',
): Promise<RuntimeDaemonClientHandle> {
  return new Promise((resolve, reject) => {
    const socket = createEndpointConnection(endpoint);
    socket.setNoDelay?.(true);

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`Timed out connecting to ${runtimeLabel} daemon (${formatRuntimeDaemonEndpoint(endpoint)})`));
    }, connectTimeoutMs);

    const emitter = new EventEmitter();
    const dummyStderr = new PassThrough();
    dummyStderr.end();
    let closedEmitted = false;
    let exitEmitted = false;
    let localKill = false;
    const handle: RuntimeDaemonClientHandle = Object.assign(emitter, {
      isDaemonClient: true as const,
      pid: undefined,
      stdin: socket,
      stdout: socket,
      stderr: dummyStderr,
      killed: false,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill() {
        handle.disconnect();
        return true;
      },
      disconnect() {
        if (handle.killed) return;
        handle.killed = true;
        localKill = true;
        socket.end();
        socket.destroy();
      },
    });

    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(handle);
    });

    socket.on('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
        return;
      }
      handle.emit('error', error);
    });

    socket.once('close', () => {
      const exitCode = localKill ? 0 : 1;
      if (!exitEmitted) {
        exitEmitted = true;
        handle.exitCode = exitCode;
        handle.emit('exit', exitCode, null);
      }
      if (!closedEmitted) {
        closedEmitted = true;
        handle.emit('close', exitCode, null);
      }
    });
  });
}

export function probeRuntimeDaemonStatus(
  endpoint: RuntimeDaemonEndpoint,
  timeoutMs = 1_500,
): Promise<RuntimeDaemonStatus | undefined> {
  return new Promise((resolve) => {
    const socket = createEndpointConnection(endpoint);
    socket.setNoDelay?.(true);
    let settled = false;
    let buffer = '';
    const finish = (status?: RuntimeDaemonStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(status);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    socket.once('error', () => finish(undefined));
    socket.once('close', () => finish(undefined));
    socket.once('connect', () => {
      const requestId = '__aod_probe_1';
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method: '__aod_daemon/status', params: {} })}\n`);
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_PROBE_FRAME_CHARS) {
        finish(undefined);
        return;
      }
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex < 0) return;
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
      try {
        const parsed = JSON.parse(line) as { result?: RuntimeDaemonStatus };
        if (parsed?.result && parsed.result.ok === true) {
          finish(parsed.result);
          return;
        }
      } catch {
        // ignore invalid status payload
      }
      finish(undefined);
    });
  });
}

export interface EnsureDetachedRuntimeDaemonOptions {
  endpoint: RuntimeDaemonEndpoint;
  entryScript: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  startupTimeoutMs?: number;
  probeTimeoutMs?: number;
  execPath?: string;
  execArgv?: string[];
  logger?: (message: string) => void;
}

export async function ensureDetachedRuntimeDaemon(
  options: EnsureDetachedRuntimeDaemonOptions,
): Promise<{ started: boolean; status?: RuntimeDaemonStatus }> {
  const probeTimeoutMs = options.probeTimeoutMs ?? 1_000;
  const existing = await probeRuntimeDaemonStatus(options.endpoint, probeTimeoutMs);
  if (existing) {
    return { started: false, status: existing };
  }

  const log = options.logger ?? (() => {});
  const execPath = options.execPath ?? process.execPath;
  const execArgv = options.execArgv ?? [];
  log(`Auto-starting detached runtime daemon via ${options.entryScript} for ${formatRuntimeDaemonEndpoint(options.endpoint)}`);
  const child = spawn(execPath, [...execArgv, options.entryScript], {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  let spawnError: Error | undefined;
  child.on('error', (error) => {
    spawnError = error;
    log(`Auto-start runtime daemon spawn error: ${error.message}`);
  });
  child.unref();

  const deadline = Date.now() + (options.startupTimeoutMs ?? 8_000);
  let delayMs = 25;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    delayMs = Math.min(120, delayMs * 2);
    if (spawnError) throw spawnError;
    const status = await probeRuntimeDaemonStatus(options.endpoint, Math.min(probeTimeoutMs, 600));
    if (status) {
      return { started: true, status };
    }
  }
  throw new Error(`Timed out waiting for auto-started runtime daemon (${formatRuntimeDaemonEndpoint(options.endpoint)})`);
}

function quoteWindowsCmdArg(value: string): string {
  if (value.length === 0) return '""';
  if (!/[\s"&|<>^()%!]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

export function buildChildSpawnSpec(
  command: string,
  args: string[],
  platform: NodeJS.Platform,
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command.trim())) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const cmdLine = [command, ...args].map(quoteWindowsCmdArg).join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command, args };
}

export interface RuntimeDaemonBridgeOptions {
  runtime?: string;
  endpoint: RuntimeDaemonEndpoint;
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  maxBufferedNotifications?: number;
  maxBufferedServerRequests?: number;
  maxBufferedResponses?: number;
  maxPendingClientFrames?: number;
  flushOnInitializeResult?: boolean;
  logger?: (message: string) => void;
}

export class RuntimeDaemonBridge {
  private child: ChildProcessWithoutNullStreams | undefined;
  private server: net.Server | undefined;
  private activeClient: net.Socket | undefined;
  private readonly connectedClients = new Set<net.Socket>();
  private stdoutBuffer = '';
  private initialized = false;
  private cachedInitializeResult: unknown = undefined;
  private readonly pendingInitializeIds = new Map<string | number, net.Socket>();
  private readonly pendingServerRequests = new Map<string | number, string>();
  private readonly bufferedNotifications: string[] = [];
  private readonly bufferedServerRequests: Array<{ id: string | number; line: string }> = [];
  private readonly bufferedResponses: Array<{ id: string | number; line: string }> = [];
  private readonly pendingClientFrames: string[] = [];
  private readonly maxBufferedNotifications: number;
  private readonly maxBufferedServerRequests: number;
  private readonly maxBufferedResponses: number;
  private readonly maxPendingClientFrames: number;
  private readonly runtime: string;
  private readonly startedAt = Date.now();
  private closed = false;
  private readonly log: (message: string) => void;

  constructor(private readonly options: RuntimeDaemonBridgeOptions) {
    this.runtime = options.runtime ?? 'codex';
    this.maxBufferedNotifications = Math.max(0, options.maxBufferedNotifications ?? 512);
    this.maxBufferedServerRequests = Math.max(0, options.maxBufferedServerRequests ?? 64);
    this.maxBufferedResponses = Math.max(0, options.maxBufferedResponses ?? 256);
    this.maxPendingClientFrames = Math.max(0, options.maxPendingClientFrames ?? 256);
    this.log = options.logger ?? ((msg) => console.log(`[${this.runtime}-daemon] ${msg}`));
  }

  get childPid(): number | undefined {
    return this.child?.pid;
  }

  get isChildAlive(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  get address(): string {
    if (this.options.endpoint.kind === 'unix') return this.options.endpoint.socketPath;
    if (this.options.endpoint.kind === 'pipe') return this.options.endpoint.pipePath;
    const addr = this.server?.address();
    if (addr && typeof addr === 'object') return `tcp://${addr.address}:${addr.port}`;
    return `tcp://${this.options.endpoint.host}:${this.options.endpoint.port}`;
  }

  status(): RuntimeDaemonStatus {
    return {
      ok: true,
      runtime: this.runtime,
      pid: process.pid,
      ...(this.child?.pid ? { childPid: this.child.pid } : {}),
      childAlive: this.isChildAlive,
      initialized: this.initialized,
      clientAttached: Boolean(this.activeClient && !this.activeClient.destroyed),
      endpointKind: this.options.endpoint.kind,
      bufferedNotifications: this.bufferedNotifications.length,
      bufferedServerRequests: this.bufferedServerRequests.length,
      bufferedResponses: this.bufferedResponses.length,
      pendingClientFrames: this.pendingClientFrames.length,
      uptimeMs: Math.max(0, Date.now() - this.startedAt),
    };
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('RuntimeDaemonBridge is closed');
    this.ensureChild();
    const server = net.createServer((socket) => this.handleClient(socket));
    this.server = server;

    try {
      if (this.options.endpoint.kind === 'unix') {
        const socketPath = this.options.endpoint.socketPath;
        mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
        if (existsSync(socketPath)) {
          const liveStatus = await probeRuntimeDaemonStatus(this.options.endpoint, 500);
          if (liveStatus) {
            throw new Error(`Runtime daemon already listening on ${socketPath} (pid=${liveStatus.pid})`);
          }
          try {
            if (lstatSync(socketPath).isSocket()) unlinkSync(socketPath);
          } catch {}
        }
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(socketPath, () => {
            server.off('error', reject);
            try { chmodSync(socketPath, 0o600); } catch {}
            resolve();
          });
        });
      } else if (this.options.endpoint.kind === 'pipe') {
        const pipePath = this.options.endpoint.pipePath;
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(pipePath, () => {
            server.off('error', reject);
            resolve();
          });
        });
      } else {
        const { host, port } = this.options.endpoint;
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, host, () => {
            server.off('error', reject);
            resolve();
          });
        });
      }
    } catch (error) {
      this.server = undefined;
      try { server.close(); } catch {}
      await this.terminateChild();
      throw error;
    }
    server.on('error', (error) => {
      this.log(`server error: ${error.message}`);
    });
    this.log(`Listening on ${this.address} (${this.runtime} pid=${this.child?.pid ?? 'none'})`);
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    this.initialized = false;
    this.cachedInitializeResult = undefined;
    this.pendingInitializeIds.clear();
    this.pendingServerRequests.clear();
    this.stdoutBuffer = '';

    const spec = buildChildSpawnSpec(this.options.command, this.options.args, process.platform);
    const child = spawn(spec.command, spec.args, {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    }) as ChildProcessWithoutNullStreams;
    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.handleChildStdout(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.log(`stderr: ${text}`);
    });
    child.on('error', (error) => {
      this.log(`child error: ${error.message}`);
    });
    child.stdin.on('error', (error) => {
      this.log(`child stdin error: ${error.message}`);
    });
    child.stdin.on('drain', () => this.flushPendingClientFrames(child));
    child.once('exit', (code, signal) => {
      this.log(`child exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
      if (this.child === child) {
        this.child = undefined;
        this.initialized = false;
        this.cachedInitializeResult = undefined;
        this.pendingInitializeIds.clear();
        this.pendingServerRequests.clear();
      }
      if (this.activeClient && !this.activeClient.destroyed) {
        this.activeClient.end();
      }
    });
    this.flushPendingClientFrames(child);
    return child;
  }

  private writeToChild(child: ChildProcessWithoutNullStreams, line: string): void {
    if (!child.stdin.writable || child.stdin.destroyed || this.pendingClientFrames.length > 0) {
      if (this.maxPendingClientFrames > 0) {
        this.pendingClientFrames.push(line);
        if (this.pendingClientFrames.length > this.maxPendingClientFrames) {
          this.pendingClientFrames.splice(0, this.pendingClientFrames.length - this.maxPendingClientFrames);
        }
      }
      return;
    }
    try {
      const ok = child.stdin.write(`${line}\n`);
      if (!ok) {
        // Backpressure active; subsequent frames queue until 'drain'.
      }
    } catch (error) {
      this.log(`child stdin write error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private flushPendingClientFrames(child: ChildProcessWithoutNullStreams): void {
    while (this.pendingClientFrames.length > 0 && child.stdin.writable && !child.stdin.destroyed) {
      const frame = this.pendingClientFrames.shift()!;
      try {
        const ok = child.stdin.write(`${frame}\n`);
        if (!ok) break;
      } catch (error) {
        this.log(`child stdin flush error: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
    }
  }

  private handleChildStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > MAX_DAEMON_FRAME_CHARS) {
      this.log(`Dropping oversized stdout buffer (${this.stdoutBuffer.length} chars)`);
      this.stdoutBuffer = '';
      return;
    }
    let start = 0;
    let newlineIndex = this.stdoutBuffer.indexOf('\n', start);
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(start, newlineIndex).replace(/\r$/, '');
      start = newlineIndex + 1;
      if (line.length > 0) this.routeChildLine(line);
      newlineIndex = this.stdoutBuffer.indexOf('\n', start);
    }
    if (start > 0) {
      this.stdoutBuffer = this.stdoutBuffer.slice(start);
    }
  }

  private bufferServerRequest(id: string | number, line: string): void {
    if (this.maxBufferedServerRequests <= 0) return;
    const existingIndex = this.bufferedServerRequests.findIndex((entry) => entry.id === id);
    if (existingIndex >= 0) {
      this.bufferedServerRequests[existingIndex] = { id, line };
    } else {
      this.bufferedServerRequests.push({ id, line });
    }
    if (this.bufferedServerRequests.length > this.maxBufferedServerRequests) {
      this.bufferedServerRequests.splice(0, this.bufferedServerRequests.length - this.maxBufferedServerRequests);
    }
  }

  private bufferResponse(id: string | number, line: string): void {
    if (this.maxBufferedResponses <= 0) return;
    this.bufferedResponses.push({ id, line });
    if (this.bufferedResponses.length > this.maxBufferedResponses) {
      this.bufferedResponses.splice(0, this.bufferedResponses.length - this.maxBufferedResponses);
    }
  }

  private routeChildLine(line: string): void {
    let parsed: Record<string, unknown> | undefined;
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }

    const hasId = Boolean(parsed && (typeof parsed.id === 'number' || typeof parsed.id === 'string'));
    const hasMethod = Boolean(parsed && typeof parsed.method === 'string');

    if (hasId && !hasMethod) {
      const id = parsed!.id as string | number;
      const initSocket = this.pendingInitializeIds.get(id);
      if (initSocket) {
        this.pendingInitializeIds.delete(id);
        if ('result' in parsed! && !('error' in parsed!)) {
          this.initialized = true;
          this.cachedInitializeResult = parsed!.result;
        }
        if (!initSocket.destroyed && initSocket.writable) {
          initSocket.write(`${line}\n`);
          if (this.options.flushOnInitializeResult && this.initialized) {
            this.flushBufferedFrames(initSocket);
          }
        }
        return;
      }
    }

    if (hasId && hasMethod) {
      const id = parsed!.id as string | number;
      if (this.activeClient && !this.activeClient.destroyed && this.activeClient.writable) {
        this.trackPendingServerRequest(id, line);
        this.activeClient.write(`${line}\n`);
      } else {
        this.bufferServerRequest(id, line);
      }
      return;
    }

    if (this.activeClient && !this.activeClient.destroyed && this.activeClient.writable) {
      this.activeClient.write(`${line}\n`);
      return;
    }

    if (hasMethod && !hasId && this.maxBufferedNotifications > 0) {
      this.bufferedNotifications.push(line);
      if (this.bufferedNotifications.length > this.maxBufferedNotifications) {
        this.bufferedNotifications.splice(0, this.bufferedNotifications.length - this.maxBufferedNotifications);
      }
    } else if (hasId && !hasMethod) {
      this.bufferResponse(parsed!.id as string | number, line);
    }
  }

  private trackPendingServerRequest(id: string | number, line: string): void {
    this.pendingServerRequests.set(id, line);
    const maxPending = Math.max(64, this.maxBufferedServerRequests * 4);
    while (this.pendingServerRequests.size > maxPending) {
      const oldestKey = this.pendingServerRequests.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingServerRequests.delete(oldestKey);
    }
  }

  private promoteActiveClient(socket: net.Socket): void {
    if (this.activeClient === socket) return;
    socket.setTimeout(0);
    if (this.activeClient && !this.activeClient.destroyed) {
      this.log('Replacing previous client connection with new AOD client');
      this.activeClient.end();
    }
    this.activeClient = socket;
    this.ensureChild();
    this.log('AOD client attached');
  }

  private handleClient(socket: net.Socket): void {
    socket.setNoDelay?.(true);
    this.connectedClients.add(socket);
    socket.setTimeout(PRE_PROMOTION_IDLE_TIMEOUT_MS, () => {
      if (this.activeClient !== socket && !socket.destroyed) {
        socket.destroy();
      }
    });

    let clientBuffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      clientBuffer += chunk;
      if (clientBuffer.length > MAX_DAEMON_FRAME_CHARS) {
        clientBuffer = '';
        this.log('Closing client connection after oversized RPC frame');
        socket.destroy();
        return;
      }
      let start = 0;
      let newlineIndex = clientBuffer.indexOf('\n', start);
      while (newlineIndex >= 0) {
        const line = clientBuffer.slice(start, newlineIndex).replace(/\r$/, '');
        start = newlineIndex + 1;
        if (line.length > 0) this.handleClientLine(socket, line);
        if (socket.destroyed) break;
        newlineIndex = clientBuffer.indexOf('\n', start);
      }
      if (start > 0) {
        clientBuffer = clientBuffer.slice(start);
      }
    });
    socket.on('error', () => {});
    socket.once('close', () => {
      this.connectedClients.delete(socket);
      for (const [id, pendingSocket] of this.pendingInitializeIds.entries()) {
        if (pendingSocket === socket) this.pendingInitializeIds.delete(id);
      }
      if (this.activeClient === socket) {
        this.activeClient = undefined;
        if (this.pendingServerRequests.size > 0) {
          for (const [id, line] of this.pendingServerRequests.entries()) {
            this.bufferServerRequest(id, line);
          }
          this.pendingServerRequests.clear();
        }
        this.log(`AOD client detached (${this.runtime} child stays alive)`);
      }
    });
  }

  private handleClientLine(socket: net.Socket, line: string): void {
    let parsed: Record<string, unknown> | undefined;
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }

    const hasId = Boolean(parsed && (typeof parsed.id === 'number' || typeof parsed.id === 'string'));
    const hasMethod = Boolean(parsed && typeof parsed.method === 'string');

    if (hasMethod && parsed!.method === '__aod_daemon/status') {
      const reply = JSON.stringify({
        jsonrpc: '2.0',
        ...(hasId ? { id: parsed!.id } : {}),
        result: this.status(),
      });
      if (!socket.destroyed && socket.writable) {
        socket.write(`${reply}\n`);
      }
      return;
    }

    this.promoteActiveClient(socket);
    const child = this.ensureChild();

    if (hasId && !hasMethod) {
      const id = parsed!.id as string | number;
      this.pendingServerRequests.delete(id);
      const bufferedIdx = this.bufferedServerRequests.findIndex((entry) => entry.id === id);
      if (bufferedIdx >= 0) this.bufferedServerRequests.splice(bufferedIdx, 1);
      this.writeToChild(child, line);
      return;
    }

    if (hasMethod && parsed!.method === 'initialize' && hasId) {
      if (this.initialized) {
        const reply = JSON.stringify({
          ...(parsed!.jsonrpc ? { jsonrpc: parsed!.jsonrpc } : {}),
          id: parsed!.id,
          result: this.cachedInitializeResult ?? {},
        });
        if (!socket.destroyed && socket.writable) {
          socket.write(`${reply}\n`);
          if (this.options.flushOnInitializeResult) {
            this.flushBufferedFrames(socket);
          }
        }
        return;
      }
      this.pendingInitializeIds.set(parsed!.id as string | number, socket);
      while (this.pendingInitializeIds.size > MAX_PENDING_INITIALIZE_IDS) {
        const oldestKey = this.pendingInitializeIds.keys().next().value;
        if (oldestKey === undefined) break;
        this.pendingInitializeIds.delete(oldestKey);
      }
      this.writeToChild(child, line);
      return;
    }

    if (hasMethod && parsed!.method === 'initialized' && !hasId) {
      if (this.initialized) {
        this.flushBufferedFrames(socket);
        return;
      }
    }

    this.writeToChild(child, line);
  }

  private flushBufferedFrames(socket: net.Socket): void {
    if (socket.destroyed || !socket.writable) return;
    socket.cork?.();
    try {
      if (this.bufferedNotifications.length > 0) {
        const pending = this.bufferedNotifications.splice(0, this.bufferedNotifications.length);
        for (const line of pending) {
          if (socket.destroyed || !socket.writable) break;
          socket.write(`${line}\n`);
        }
      }
      if (this.bufferedResponses.length > 0) {
        const responses = this.bufferedResponses.splice(0, this.bufferedResponses.length);
        for (const entry of responses) {
          if (socket.destroyed || !socket.writable) break;
          socket.write(`${entry.line}\n`);
        }
      }
      if (this.bufferedServerRequests.length > 0) {
        const requests = this.bufferedServerRequests.splice(0, this.bufferedServerRequests.length);
        for (const entry of requests) {
          if (socket.destroyed || !socket.writable) break;
          this.trackPendingServerRequest(entry.id, entry.line);
          socket.write(`${entry.line}\n`);
        }
      }
    } finally {
      socket.uncork?.();
    }
  }

  private async terminateChild(): Promise<void> {
    if (!this.child || this.child.exitCode !== null) {
      this.child = undefined;
      return;
    }
    const child = this.child;
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
    try {
      if (process.platform === 'win32' && child.pid) {
        execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => {});
      } else {
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
        } else {
          child.kill('SIGTERM');
        }
      }
    } catch {}
    let graceTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, 3_000);
          graceTimer.unref?.();
        }),
      ]);
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
    }
    if (child.exitCode === null) {
      try {
        if (process.platform !== 'win32' && child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        } else {
          child.kill('SIGKILL');
        }
      } catch {}
    }
    this.child = undefined;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const socket of this.connectedClients) {
      if (!socket.destroyed) {
        socket.end();
        socket.destroy();
      }
    }
    this.connectedClients.clear();
    this.activeClient = undefined;
    this.pendingInitializeIds.clear();
    this.pendingServerRequests.clear();
    this.bufferedNotifications.length = 0;
    this.bufferedServerRequests.length = 0;
    this.bufferedResponses.length = 0;
    this.pendingClientFrames.length = 0;
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
    }
    if (this.options.endpoint.kind === 'unix' && existsSync(this.options.endpoint.socketPath)) {
      try {
        if (lstatSync(this.options.endpoint.socketPath).isSocket()) unlinkSync(this.options.endpoint.socketPath);
      } catch {}
    }
    await this.terminateChild();
  }
}
