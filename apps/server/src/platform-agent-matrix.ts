/**
 * Four-agent x three-platform capability matrix helper
 * (PLT-08, PLT-09, PLT-10, PLT-12, PLT-13, PLT-14, PLT-15).
 */

export type AgentFamily = 'codex' | 'claude' | 'openclaw' | 'hermes';
export type HostPlatform = 'linux' | 'darwin' | 'win32';

export interface AgentPlatformSupport {
  pty: boolean;
  sandbox: boolean;
  nativeResume: boolean;
}

export function getAgentPlatformCapabilities(agent: AgentFamily, platform: HostPlatform): AgentPlatformSupport {
  return {
    pty: true,
    sandbox: platform !== 'win32' || agent === 'codex',
    nativeResume: agent !== 'hermes',
  };
}
