import type {
  HandoffContextTier,
  ProjectCreateInput,
  ProjectPatchInput,
  SessionProjectBinding,
  SessionProjectBindingInput,
  WorkspaceProject,
} from '@agentopsdeck/shared';

async function projectJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`);
  }
  return data as T;
}

export const projectsApi = {
  list: (signal?: AbortSignal) =>
    projectJson<{ projects: WorkspaceProject[] }>('/api/hub/v1/projects', signal ? { signal } : undefined),
  get: (projectId: string, signal?: AbortSignal) =>
    projectJson<{ project: WorkspaceProject }>(`/api/hub/v1/projects/${encodeURIComponent(projectId)}`, signal ? { signal } : undefined),
  create: (input: ProjectCreateInput) =>
    projectJson<{ project: WorkspaceProject }>('/api/hub/v1/projects', { method: 'POST', body: JSON.stringify(input) }),
  update: (projectId: string, patch: ProjectPatchInput) =>
    projectJson<{ project: WorkspaceProject }>(`/api/hub/v1/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  remove: (projectId: string) =>
    projectJson<{ ok: boolean }>(`/api/hub/v1/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' }),
  fileRoots: (projectId: string, signal?: AbortSignal) =>
    projectJson<{
      projectId: string;
      roots: Array<{
        projectId: string;
        envId: string;
        envLabel: string;
        connectionId: string;
        platform: string;
        slotId: string;
        slotLabel: string;
        path: string;
        isPrimary: boolean;
        readOnly: boolean;
        logicalUri: string;
      }>;
    }>(`/api/hub/v1/projects/${encodeURIComponent(projectId)}/files/roots`, signal ? { signal } : undefined),
  getSessionBinding: (hubSessionId: string, signal?: AbortSignal) =>
    projectJson<{ binding: SessionProjectBinding | null; workspace: unknown }>(
      `/api/hub/v1/sessions/${encodeURIComponent(hubSessionId)}/project-binding`,
      signal ? { signal } : undefined,
    ),
  setSessionBinding: (hubSessionId: string, input: SessionProjectBindingInput) =>
    projectJson<{ binding: SessionProjectBinding; workspace: unknown }>(
      `/api/hub/v1/sessions/${encodeURIComponent(hubSessionId)}/project-binding`,
      { method: 'PUT', body: JSON.stringify(input) },
    ),
  promoteSubagent: (hubSessionId: string) =>
    projectJson<{ binding: SessionProjectBinding }>(
      `/api/hub/v1/sessions/${encodeURIComponent(hubSessionId)}/promote-subagent`,
      { method: 'POST', body: '{}' },
    ),
  handoverSession: (
    hubSessionId: string,
    input: {
      targetRuntime: string;
      targetEnvId?: string;
      targetConnectionId?: string;
      slotId?: string;
      goal?: string;
      tier?: HandoffContextTier;
      transferPaths?: string[];
      idempotencyKey?: string;
    },
  ) =>
    projectJson<{ status: string; taskId: string; childHubSessionId?: string; message?: string }>(
      `/api/hub/v1/sessions/${encodeURIComponent(hubSessionId)}/handover`,
      {
        method: 'POST',
        ...(input.idempotencyKey ? { headers: { 'idempotency-key': input.idempotencyKey } } : {}),
        body: JSON.stringify(input),
      },
    ),
};
