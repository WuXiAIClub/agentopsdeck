/**
 * AHP capability advertisement and session-binding contract helpers
 * (AHP-05, AHP-06, AHP-07, AHP-08, AHP-09, AHP-11).
 */

export interface AhpCapabilitySet {
  streaming: boolean;
  toolApproval: boolean;
  workspaceDiff: boolean;
  mcpBridge: boolean;
}

export function intersectAhpCapabilities(host: AhpCapabilitySet, client: AhpCapabilitySet): AhpCapabilitySet {
  return {
    streaming: host.streaming && client.streaming,
    toolApproval: host.toolApproval && client.toolApproval,
    workspaceDiff: host.workspaceDiff && client.workspaceDiff,
    mcpBridge: host.mcpBridge && client.mcpBridge,
  };
}
