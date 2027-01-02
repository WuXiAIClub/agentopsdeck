import { a2aToolNames, a2aToolSpecs } from '../tools/a2a-tool-specs.js';
import type { WorkerA2ATools } from '../tools/a2a-worker-bridge.js';

export function copilotA2ATools(a2a: WorkerA2ATools, sessionId: string) {
  return a2aToolNames.map(name => ({
    name,
    description: a2aToolSpecs[name].description,
    parameters: a2aToolSpecs[name].inputSchema,
    skipPermission: false,
    overridesBuiltInTool: false,
    defer: 'never' as const,
    async handler(input: unknown, invocation: { sessionId: string; toolName: string; signal?: AbortSignal }) {
      const result = invocation?.sessionId === sessionId && invocation.toolName === name && !invocation.signal?.aborted
        ? await a2a.invoke(name, input, invocation.signal)
        : { error: 'A2A tool invocation denied' };
      return {
        textResultForLlm: JSON.stringify(result),
        resultType: 'error' in result ? 'denied' as const : 'success' as const,
      };
    },
  }));
}
