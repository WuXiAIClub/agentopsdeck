import { handleA2AMcpJsonRpcMessage, loadWorkerA2AToolsFromLeaseFile } from './a2a-worker-bridge.js';

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const leaseFilePath = process.argv[2];

if (!leaseFilePath) {
  process.exit(1);
}

let closing = false;
let bridgePromise: ReturnType<typeof loadWorkerA2AToolsFromLeaseFile> | undefined;

const getBridge = () => {
  if (!bridgePromise) {
    bridgePromise = loadWorkerA2AToolsFromLeaseFile(leaseFilePath, () => !closing);
  }
  return bridgePromise;
};

const closeBridge = async () => {
  if (closing) return;
  closing = true;
  try {
    const bridge = await bridgePromise;
    bridge?.close();
  } catch {
    // Ignore close errors during shutdown.
  }
};

process.on('SIGTERM', () => {
  void closeBridge().finally(() => process.exit(0));
});
process.on('SIGINT', () => {
  void closeBridge().finally(() => process.exit(0));
});

const writeResponse = (response: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(response)}\n`);
};

let buffer = Buffer.alloc(0);

const processLine = async (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: unknown;
  try {
    message = JSON.parse(trimmed);
  } catch {
    writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  try {
    const bridge = await getBridge();
    if (!bridge) {
      writeResponse({
        jsonrpc: '2.0',
        id: message && typeof message === 'object' && 'id' in message ? (message as { id: unknown }).id : null,
        error: { code: -32000, message: 'A2A lease unavailable' },
      });
      return;
    }
    const response = await handleA2AMcpJsonRpcMessage(message, bridge);
    if (response) writeResponse(response);
  } catch {
    writeResponse({
      jsonrpc: '2.0',
      id: message && typeof message === 'object' && 'id' in message ? (message as { id: unknown }).id : null,
      error: { code: -32000, message: 'A2A bridge error' },
    });
  }
};

let queue = Promise.resolve();

process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  if (buffer.byteLength > MAX_FRAME_BYTES) {
    buffer = Buffer.alloc(0);
    writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Frame too large' } });
    return;
  }
  while (true) {
    const idx = buffer.indexOf(0x0a);
    if (idx === -1) break;
    const line = buffer.subarray(0, idx).toString('utf8');
    buffer = buffer.subarray(idx + 1);
    queue = queue.then(() => processLine(line));
  }
});

process.stdin.on('end', () => {
  void queue.then(() => closeBridge()).finally(() => process.exit(0));
});
