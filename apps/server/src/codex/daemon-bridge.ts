import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

export type CodexDaemonEndpoint =
  | { kind: 'unix'; socketPath: string }
  | { kind: 'tcp'; host: string; port: number };

export function parseCodexDaemonEndpoint(rawSocket?: string, rawUrl?: string): CodexDaemonEndpoint | undefined {
  const socketPath = rawSocket?.trim();
  if (socketPath) {
    if (!path.isAbsolute(socketPath) || socketPath.includes('\0')) {
      throw new Error('AOD_CODEX_DAEMON_SOCKET must be an absolute path without null bytes');
    }
    return { kind: 'unix', socketPath };
  }
  const urlText = rawUrl?.trim();
  if (!urlText) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(urlText);
  } catch {
    throw new Error('AOD_CODEX_DAEMON_URL must be a valid tcp://127.0.0.1:<port> URL');
  }
  if (parsed.protocol !== 'tcp:') {
    throw new Error('AOD_CODEX_DAEMON_URL must use the tcp:// protocol');
  }
  const host = parsed.hostname;
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    throw new Error('AOD_CODEX_DAEMON_URL must target loopback (127.0.0.1, ::1, or localhost)');
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('AOD_CODEX_DAEMON_URL must specify a valid port (1..65535)');
  }
  return { kind: 'tcp', host: host === 'localhost' ? '127.0.0.1' : host, port };
}

export interface CodexDaemonClientHandle extends EventEmitter {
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

export function connectCodexDaemon(
  endpoint: CodexDaemonEndpoint,
  connectTimeoutMs = 5_000,
): Promise<CodexDaemonClientHandle> {
  return new Promise((resolve, reject) => {
    const socket = endpoint.kind === 'unix'
      ? net.createConnection({ path: endpoint.socketPath })
      : net.createConnection({ host: endpoint.host, port: endpoint.port });
    socket.setNoDelay?.(true);

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`Timed out connecting to Codex daemon (${endpoint.kind === 'unix' ? endpoint.socketPath : `${endpoint.host}:${endpoint.port}`})`));
    }, connectTimeoutMs);

    const emitter = new EventEmitter();
    const dummyStderr = new EventEmitter() as unknown as Readable;
    let closedEmitted = false;
    let exitEmitted = false;
    const handle: CodexDaemonClientHandle = Object.assign(emitter, {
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
      if (!exitEmitted) {
        exitEmitted = true;
        handle.exitCode = 0;
        handle.emit('exit', 0, null);
      }
      if (!closedEmitted) {
        closedEmitted = true;
        handle.emit('close', 0, null);
      }
    });
  });
}

export interface CodexDaemonBridgeOptions {
  endpoint: CodexDaemonEndpoint;
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  maxBufferedNotifications?: number;
  maxBufferedServerRequests?: number;
  logger?: (message: string) => void;
}

export class CodexDaemonBridge {
  private child: ChildProcessWithoutNullStreams | undefined;
  private server: net.Server | undefined;
  private activeClient: net.Socket | undefined;
  private stdoutBuffer = '';
  private initialized = false;
  private cachedInitializeResult: unknown = undefined;
  private pendingInitializeIds = new Map<string | number, net.Socket>();
  private readonly bufferedNotifications: string[] = [];
  private readonly maxBufferedNotifications: number;
  private readonly pendingServerRequests = new Map<string, string>();
  private readonly maxBufferedServerRequests: number;
  private closed = false;
  private readonly log: (message: string) => void;

  constructor(private readonly options: CodexDaemonBridgeOptions) {
    this.maxBufferedNotifications = Math.max(0, options.maxBufferedNotifications ?? 256);
    this.maxBufferedServerRequests = Math.max(1, options.maxBufferedServerRequests ?? 64);
    this.log = options.logger ?? ((msg) => console.log(`[codex-daemon] ${msg}`));
  }

  private static rpcIdKey(id: string | number): string {
    return `${typeof id}:${String(id)}`;
  }

  get childPid(): number | undefined {
    return this.child?.pid;
  }

  get isChildAlive(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  get address(): string {
    if (this.options.endpoint.kind === 'unix') return this.options.endpoint.socketPath;
    const addr = this.server?.address();
    if (addr && typeof addr === 'object') return `tcp://${addr.address}:${addr.port}`;
    return `tcp://${this.options.endpoint.host}:${this.options.endpoint.port}`;
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('CodexDaemonBridge is closed');
    this.ensureChild();
    const server = net.createServer((socket) => this.handleClient(socket));
    this.server = server;

    if (this.options.endpoint.kind === 'unix') {
      const socketPath = this.options.endpoint.socketPath;
      mkdirSync(path.dirname(socketPath), { recursive: true });
      if (existsSync(socketPath)) {
        try { unlinkSync(socketPath); } catch {}
      }
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, () => {
          server.off('error', reject);
          try { chmodSync(socketPath, 0o600); } catch {}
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
    this.log(`Listening on ${this.address} (codex pid=${this.child?.pid ?? 'none'})`);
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
    const child = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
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
    return child;
  }

  private handleChildStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.length > 0) this.routeChildLine(line);
      newlineIndex = this.stdoutBuffer.indexOf('\n');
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

    if (parsed && (typeof parsed.id === 'number' || typeof parsed.id === 'string') && !('method' in parsed)) {
      const initSocket = this.pendingInitializeIds.get(parsed.id);
      if (initSocket) {
        this.pendingInitializeIds.delete(parsed.id);
        if ('result' in parsed && !('error' in parsed)) {
          this.initialized = true;
          this.cachedInitializeResult = parsed.result;
        }
        if (!initSocket.destroyed && initSocket.writable) {
          initSocket.write(`${line}\n`);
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
      const idKey = CodexDaemonBridge.rpcIdKey(parsed!.id as string | number);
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

  private handleClient(socket: net.Socket): void {
    socket.setNoDelay?.(true);
    if (this.activeClient && this.activeClient !== socket && !this.activeClient.destroyed) {
      this.log('Replacing previous client connection with new AOD client');
      this.activeClient.end();
    }
    this.activeClient = socket;
    this.ensureChild();
    this.log('AOD client attached');

    let clientBuffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      clientBuffer += chunk;
      let newlineIndex = clientBuffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = clientBuffer.slice(0, newlineIndex).replace(/\r$/, '');
        clientBuffer = clientBuffer.slice(newlineIndex + 1);
        if (line.length > 0) this.handleClientLine(socket, line);
        newlineIndex = clientBuffer.indexOf('\n');
      }
    });
    socket.on('error', () => {});
    socket.once('close', () => {
      if (this.activeClient === socket) {
        this.activeClient = undefined;
        this.log('AOD client detached (Codex child stays alive)');
      }
    });
  }

  private handleClientLine(socket: net.Socket, line: string): void {
    const child = this.ensureChild();
    let parsed: Record<string, unknown> | undefined;
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }

    if (parsed && parsed.method === 'initialize' && (typeof parsed.id === 'number' || typeof parsed.id === 'string')) {
      if (this.initialized) {
        const reply = JSON.stringify({ id: parsed.id, result: this.cachedInitializeResult ?? {} });
        if (!socket.destroyed && socket.writable) socket.write(`${reply}\n`);
        return;
      }
      this.pendingInitializeIds.set(parsed.id, socket);
    }

    if (parsed && parsed.method === 'initialized' && !('id' in parsed)) {
      if (this.initialized) {
        this.flushBufferedMessages(socket);
        return;
      }
    }

    if (parsed && !('method' in parsed) && (typeof parsed.id === 'number' || typeof parsed.id === 'string')) {
      this.pendingServerRequests.delete(CodexDaemonBridge.rpcIdKey(parsed.id));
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
    this.closed = true;
    if (this.activeClient && !this.activeClient.destroyed) {
      this.activeClient.end();
      this.activeClient.destroy();
    }
    this.activeClient = undefined;
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
    }
    if (this.options.endpoint.kind === 'unix' && existsSync(this.options.endpoint.socketPath)) {
      try { unlinkSync(this.options.endpoint.socketPath); } catch {}
    }
    if (this.child && this.child.exitCode === null) {
      const child = this.child;
      const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
      try { child.kill('SIGTERM'); } catch {}
      await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3_000))]);
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    this.child = undefined;
  }
}
