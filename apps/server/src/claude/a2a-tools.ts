import { createRequire } from 'node:module';
import {
  A2A_TOOL_DELEGATE,
  A2A_TOOL_MANAGE,
  A2A_TOOL_PEERS,
  A2A_TOOL_SEND_INPUT,
  a2aToolNames,
  a2aToolSpecs,
} from '../tools/a2a-tool-specs.js';
import type { WorkerA2ATools } from '../tools/a2a-worker-bridge.js';
import type { BoardMcpSdk } from './board-tools.js';

type ZodSchema = {
  max(n: number): ZodSchema;
  optional(): ZodSchema;
};
type Zod = {
  string(): ZodSchema;
  boolean(): ZodSchema;
  enum(values: readonly string[]): ZodSchema;
  array(value: ZodSchema): ZodSchema;
};

export const claudeA2AToolName = (name: string) => `mcp__agentopsdeck_a2a__${name}`;

export function claudeA2AServer(entry: string, sdk: BoardMcpSdk, a2a: WorkerA2ATools) {
  if (typeof sdk.createSdkMcpServer !== 'function') throw new Error('A2A tool SDK unavailable');
  const z = createRequire(entry)('zod') as Zod;

  const schemas: Record<string, Record<string, ZodSchema>> = {
    [A2A_TOOL_PEERS]: {},
    [A2A_TOOL_DELEGATE]: {
      mode: z.enum(['subagent', 'handover']),
      targetRuntime: z.enum(['codex', 'antigravity', 'claude-code', 'ghcp', 'hermes']),
      targetEnvId: z.string().max(64).optional(),
      slotId: z.string().max(64).optional(),
      role: z.string().max(80),
      goal: z.string().max(16000),
      contextSummary: z.string().max(32000).optional(),
      permissionTier: z.enum(['read-only', 'workspace-auto', 'full-auto']).optional(),
      wait: z.boolean().optional(),
      transferPaths: z.array(z.string().max(1024)).max(32).optional(),
      returnPaths: z.array(z.string().max(1024)).max(32).optional(),
      reuseChildSessionId: z.string().max(256).optional(),
    },
    [A2A_TOOL_SEND_INPUT]: {
      taskId: z.string().max(128),
      message: z.string().max(16000),
      wait: z.boolean().optional(),
    },
    [A2A_TOOL_MANAGE]: {
      taskId: z.string().max(128),
      action: z.enum(['status', 'cancel', 'close']),
    },
  };

  return sdk.createSdkMcpServer({
    name: 'agentopsdeck_a2a',
    version: '1.0.0',
    tools: a2aToolNames.map(name => ({
      name,
      description: a2aToolSpecs[name].description,
      inputSchema: schemas[name] as never,
      async handler(input: unknown, extra?: { signal?: AbortSignal }) {
        const result = await a2a.invoke(name, input, extra?.signal);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: 'error' in result };
      },
    })),
  });
}
