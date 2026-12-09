import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

export type AntigravityDaemonEndpoint =
  | { kind: 'unix'; socketPath: string }
  | { kind: 'tcp'; host: string; port: number };

export function parseAntigravityDaemonEndpoint(
  socketPath?: string,
  daemonUrl?: string,
): AntigravityDaemonEndpoint | undefined {
  const trimmedSocket = socketPath?.trim();
  if (trimmedSocket) {
    if (!path.isAbsolute(trimmedSocket) || trimmedSocket.includes('\0')) {
      throw new Error('AOD_ANTIGRAVITY_DAEMON_SOCKET must be an absolute path without null bytes');
    }
    return { kind: 'unix', socketPath: trimmedSocket };
  }
  const trimmedUrl = daemonUrl?.trim();
  if (!trimmedUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    throw new Error('AOD_ANTIGRAVITY_DAEMON_URL must be a valid tcp://127.0.0.1:<port> URL');
  }
  if (parsed.protocol !== 'tcp:') {
    throw new Error('AOD_ANTIGRAVITY_DAEMON_URL must use the tcp:// protocol');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    throw new Error('AOD_ANTIGRAVITY_DAEMON_URL must target loopback (127.0.0.1, ::1, or localhost)');
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('AOD_ANTIGRAVITY_DAEMON_URL must specify a valid port (1..65535)');
  }
  return { kind: 'tcp', host: host === 'localhost' ? '127.0.0.1' : host, port };
}

export interface AntigravityDaemonClientHandle {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly socket: net.Socket;
  readonly endpoint: AntigravityDaemonEndpoint;
  disconnect(): void;
}

export function connectAntigravityDaemon(
  endpoint: AntigravityDaemonEndpoint,
  timeoutMs = 5_000,
): Promise<AntigravityDaemonClientHandle> {
  return new Promise((resolve, reject) => {
    const socket = endpoint.kind === 'unix'
      ? net.createConnection({ path: endpoint.socketPath })
      : net.createConnection({ host: endpoint.host, port: endpoint.port });

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`Timed out connecting to Antigravity daemon (${describeAntigravityDaemonEndpoint(endpoint)})`));
    }, timeoutMs);

    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };

    socket.once('error', onError);
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('error', onError);
      resolve({
        stdin: socket,
        stdout: socket,
        socket,
        endpoint,
        disconnect: () => {
          if (!socket.destroyed) socket.destroy();
        },
      });
    });
  });
}

export function probeAntigravityDaemon(
  endpoint: AntigravityDaemonEndpoint,
  timeoutMs = 1_500,
): Promise<boolean> {
  return connectAntigravityDaemon(endpoint, timeoutMs).then(
    (handle) => {
      handle.disconnect();
      return true;
    },
    () => false,
  );
}

export function describeAntigravityDaemonEndpoint(endpoint: AntigravityDaemonEndpoint): string {
  return endpoint.kind === 'unix'
    ? `unix://${endpoint.socketPath}`
    : `tcp://${endpoint.host}:${endpoint.port}`;
}

export interface AntigravityDaemonBridgeOptions {
  endpoint: AntigravityDaemonEndpoint;
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  maxBufferedNotifications?: number;
  maxBufferedServerRequests?: number;
  logger?: (message: string) => void;
}

export class AntigravityDaemonBridge {
  private child: ChildProcessWithoutNullStreams | undefined;
  private server: net.Server | undefined;
  private activeClient: net.Socket | undefined;
  private stdoutBuffer = '';
  private initialized = false;
  private cachedInitializeResult: unknown;
  private pendingInitializeIds = new Map<string | number, net.Socket>();
  private readonly bufferedNotifications: string[] = [];
  private readonly maxBufferedNotifications: number;
  private readonly pendingServerRequests = new Map<string, string>();
  private readonly maxBufferedServerRequests: number;
  private closed = false;
  private readonly log: (message: string) => void;

  constructor(private readonly options: AntigravityDaemonBridgeOptions) {
    this.maxBufferedNotifications = Math.max(0, options.maxBufferedNotifications ?? 512);
    this.maxBufferedServerRequests = Math.max(1, options.maxBufferedServerRequests ?? 64);
    this.log = options.logger ?? ((msg) => console.log(`[antigravity-daemon] ${msg}`));
  }

  private static rpcIdKey(id: string | number): string {
    return `${typeof id}:${String(id)}`;
  }

  get childPid(): number | undefined {
    return this.child?.pid;
  }

  get isChildAlive(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  get hasActiveClient(): boolean {
    return Boolean(this.activeClient && !this.activeClient.destroyed);
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('AntigravityDaemonBridge has already been closed');
    this.ensureChild();
    await this.startListener();
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    this.initialized = false;
    this.cachedInitializeResult = undefined;
    this.pendingInitializeIds.clear();
    this.pendingServerRequests.clear();
    this.stdoutBuffer = '';
    const isWindows = process.platform === 'win32';
    const child = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      shell: false,
      windowsHide: isWindows,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.log(`Started Antigravity ACP child (pid=${child.pid ?? 'unknown'})`);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.handleChildStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text) this.log(`[acp stderr] ${text}`);
    });
    child.on('exit', (code, signal) => {
      this.log(`Antigravity ACP child exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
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
    child.on('error', (error) => {
      this.log(`Antigravity ACP child error: ${error.message}`);
    });
    return child;
  }

  private handleChildStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.trim()) {
        this.routeChildLine(line);
      }
      newlineIndex = this.stdoutBuffer.indexOf('\n');
    }
  }

  private routeChildLine(line: string): void {
    let parsed: Record<string, unknown> | undefined;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }

    if (parsed && !('method' in parsed) && (typeof parsed.id === 'number' || typeof parsed.id === 'string')) {
      const waitingSocket = this.pendingInitializeIds.get(parsed.id);
      if (waitingSocket) {
        this.pendingInitializeIds.delete(parsed.id);
        if (!('error' in parsed)) {
          this.initialized = true;
          this.cachedInitializeResult = parsed.result;
        }
        if (!waitingSocket.destroyed && waitingSocket.writable) {
          waitingSocket.write(`${line}\n`);
        }
        return;
      }
    }

    const isServerRequest = Boolean(
      parsed
      && typeof parsed.method === 'string'
      && (typeof parsed.id === 'number' || typeof parsed.id === 'string'),
    );
    if (isServerRequest) {
      const idKey = AntigravityDaemonBridge.rpcIdKey(parsed!.id as string | number);
      this.pendingServerRequests.set(idKey, line);
      while (this.pendingServerRequests.size > this.maxBufferedServerRequests) {
        const oldestKey = this.pendingServerRequests.keys().next().value;
        if (oldestKey === undefined) break;
        this.pendingServerRequests.delete(oldestKey);
      }
    }

    if (this.activeClient && !this.activeClient.destroyed && this.activeClient.writable) {
      this.activeClient.write(`${line}\n`);
    } else if (parsed && typeof parsed.method === 'string' && !('id' in parsed) && this.maxBufferedNotifications > 0) {
      this.bufferedNotifications.push(line);
      if (this.bufferedNotifications.length > this.maxBufferedNotifications) {
        this.bufferedNotifications.splice(0, this.bufferedNotifications.length - this.maxBufferedNotifications);
      }
    }
  }

  private startListener(): Promise<void> {
    const endpoint = this.options.endpoint;
    if (endpoint.kind === 'unix') {
      mkdirSync(path.dirname(endpoint.socketPath), { recursive: true, mode: 0o700 });
      if (existsSync(endpoint.socketPath)) {
        try { unlinkSync(endpoint.socketPath); } catch { /* ignore stale unlink errors */ }
      }
    }

    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.handleClientConnection(socket));
      this.server = server;
      server.once('error', reject);
      const onListen = () => {
        server.off('error', reject);
        if (endpoint.kind === 'unix') {
          try { chmodSync(endpoint.socketPath, 0o600); } catch { /* best-effort */ }
        }
        this.log(`Listening on ${describeAntigravityDaemonEndpoint(endpoint)}`);
        resolve();
      };
      if (endpoint.kind === 'unix') {
        server.listen(endpoint.socketPath, onListen);
      } else {
        server.listen(endpoint.port, endpoint.host, onListen);
      }
    });
  }

  private handleClientConnection(socket: net.Socket): void {
    if (this.activeClient && !this.activeClient.destroyed) {
      this.log('New AOD client connected; replacing previous client socket while preserving Antigravity ACP child.');
      this.activeClient.destroy();
    }
    this.activeClient = socket;
    socket.setEncoding('utf8');
    let clientBuffer = '';

    socket.on('data', (chunk: string) => {
      clientBuffer += chunk;
      let newlineIndex = clientBuffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = clientBuffer.slice(0, newlineIndex).replace(/\r$/, '');
        clientBuffer = clientBuffer.slice(newlineIndex + 1);
        if (line.trim()) {
          this.handleClientLine(socket, line);
        }
        newlineIndex = clientBuffer.indexOf('\n');
      }
    });

    const cleanup = () => {
      if (this.activeClient === socket) {
        this.activeClient = undefined;
      }
      for (const [id, waiting] of this.pendingInitializeIds.entries()) {
        if (waiting === socket) this.pendingInitializeIds.delete(id);
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private handleClientLine(socket: net.Socket, line: string): void {
    const child = this.ensureChild();
    let parsed: Record<string, unknown> | undefined;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }

    if (parsed && parsed.method === 'initialize' && (typeof parsed.id === 'number' || typeof parsed.id === 'string')) {
      if (this.initialized && this.cachedInitializeResult !== undefined) {
        if (!socket.destroyed && socket.writable) {
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: this.cachedInitializeResult })}\n`);
          this.flushBufferedMessages(socket);
        }
        return;
      }
      this.pendingInitializeIds.set(parsed.id, socket);
    }

    if (parsed && !('method' in parsed) && (typeof parsed.id === 'number' || typeof parsed.id === 'string')) {
      this.pendingServerRequests.delete(AntigravityDaemonBridge.rpcIdKey(parsed.id));
    }

    if (child.stdin.writable) {
      child.stdin.write(`${line}\n`);
    }
  }

  private flushBufferedMessages(socket: net.Socket): void {
    if (this.bufferedNotifications.length > 0) {
      const pending = this.bufferedNotifications.splice(0, this.bufferedNotifications.length);
      for (const line of pending) {
        if (socket.destroyed || !socket.writable) break;
        socket.write(`${line}\n`);
      }
    }
    if (this.pendingServerRequests.size > 0) {
      for (const line of this.pendingServerRequests.values()) {
        if (socket.destroyed || !socket.writable) break;
        socket.write(`${line}\n`);
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.activeClient && !this.activeClient.destroyed) {
      this.activeClient.destroy();
    }
    this.activeClient = undefined;
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server?.close(() => resolve());
      });
      this.server = undefined;
    }
    if (this.options.endpoint.kind === 'unix' && existsSync(this.options.endpoint.socketPath)) {
      try { unlinkSync(this.options.endpoint.socketPath); } catch { /* ignore */ }
    }
    if (this.child && this.child.exitCode === null) {
      this.child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (this.child && this.child.exitCode === null) {
            this.child.kill('SIGKILL');
          }
          resolve();
        }, 3_000);
        this.child?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.child = undefined;
  }
}
