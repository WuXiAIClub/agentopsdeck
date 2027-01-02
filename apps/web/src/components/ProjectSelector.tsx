import { useEffect, useState } from 'react';
import type { HostPlatform, WorkspaceProject } from '@agentopsdeck/shared';
import { projectsApi } from '../lib/projects-api';
import { useI18n } from '../lib/i18n';

export type ProjectSelectionValue = {
  projectId?: string | undefined;
  envId?: string | undefined;
  slotId?: string | undefined;
  connectionId?: string | undefined;
  cwd?: string | undefined;
};

function deriveSlug(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return ascii && /^[a-z0-9]/.test(ascii) ? ascii : `proj-${Date.now().toString(36)}`;
}

function guessPlatformFromPath(rawPath: string): HostPlatform {
  if (/^[a-zA-Z]:[\\/]/.test(rawPath) || rawPath.startsWith('\\\\')) return 'win32';
  if (typeof navigator !== 'undefined' && /mac/i.test(navigator.userAgent)) return 'darwin';
  return 'linux';
}

export function ProjectSelector({
  projects: externalProjects,
  value,
  onChange,
  mode = 'create',
  disabled,
  allowCreate = false,
  defaultConnectionId = 'local',
  defaultEnvLabel = 'Local',
  onProjectCreated,
}: {
  projects?: readonly WorkspaceProject[] | undefined;
  value: ProjectSelectionValue;
  onChange: (next: ProjectSelectionValue) => void;
  mode?: 'create' | 'filter' | undefined;
  disabled?: boolean | undefined;
  allowCreate?: boolean | undefined;
  defaultConnectionId?: string | undefined;
  defaultEnvLabel?: string | undefined;
  onProjectCreated?: ((project: WorkspaceProject) => void) | undefined;
}) {
  const { t } = useI18n();
  const [loadedProjects, setLoadedProjects] = useState<WorkspaceProject[]>([]);
  const [creatingOpen, setCreatingOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPath, setNewPath] = useState('');
  const [saving, setSaving] = useState(false);
  const [createError, setCreateError] = useState('');

  useEffect(() => {
    if (externalProjects !== undefined) return;
    const controller = new AbortController();
    void projectsApi.list(controller.signal).then((res) => {
      if (!controller.signal.aborted && Array.isArray(res?.projects)) {
        setLoadedProjects(res.projects);
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [externalProjects]);

  const projects = externalProjects ?? loadedProjects;

  if (projects.length === 0 && !allowCreate) return null;

  const selectedProject = value.projectId
    ? projects.find((project) => project.projectId === value.projectId)
    : undefined;

  const handleQuickCreate = async () => {
    const trimmedName = newName.trim();
    const trimmedPath = newPath.trim();
    if (!trimmedName) return;
    setSaving(true);
    setCreateError('');
    try {
      const slug = deriveSlug(trimmedName);
      const platform = trimmedPath ? guessPlatformFromPath(trimmedPath) : 'linux';
      const envId = defaultConnectionId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32) || 'local';
      const res = await projectsApi.create({
        slug,
        name: trimmedName,
        defaultSlotId: 'main',
        slots: [{ slotId: 'main', label: 'Main', isPrimary: true }],
        ...(trimmedPath
          ? {
            defaultEnvId: envId,
            environments: [{
              envId,
              connectionId: defaultConnectionId || 'local',
              label: defaultEnvLabel || 'Local',
              platform,
              roleTag: 'dev',
              slotPaths: { main: trimmedPath },
            }],
          }
          : {}),
      });
      setNewName('');
      setNewPath('');
      setCreatingOpen(false);
      if (externalProjects === undefined) {
        setLoadedProjects((prev) => [res.project, ...prev.filter((p) => p.projectId !== res.project.projectId)]);
      }
      onProjectCreated?.(res.project);
      onChange({
        projectId: res.project.projectId,
        ...(trimmedPath ? { envId, slotId: 'main', connectionId: defaultConnectionId || 'local', cwd: trimmedPath } : { slotId: 'main' }),
      });
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (mode === 'filter') {
    if (projects.length === 0) return null;
    return (
      <select
        name="projectFilter"
        aria-label={t('Project')}
        className="project-selector-select"
        value={value.projectId ?? ''}
        disabled={disabled}
        onChange={(event) => {
          const nextProjectId = event.target.value;
          onChange(nextProjectId ? { projectId: nextProjectId } : {});
        }}
      >
        <option value="">{t('All projects')}</option>
        {projects.map((project) => (
          <option key={project.projectId} value={project.projectId}>
            {project.name}
          </option>
        ))}
      </select>
    );
  }

  const environments = selectedProject?.environments ?? [];
  const slots = selectedProject?.slots ?? [];
  const selectedEnv =
    (value.envId ? environments.find((env) => env.envId === value.envId) : undefined) ??
    (selectedProject?.defaultEnvId
      ? environments.find((env) => env.envId === selectedProject.defaultEnvId)
      : undefined) ??
    environments[0];
  const selectedSlot =
    (value.slotId ? slots.find((slot) => slot.slotId === value.slotId) : undefined) ??
    (selectedProject?.defaultSlotId
      ? slots.find((slot) => slot.slotId === selectedProject.defaultSlotId)
      : undefined) ??
    slots[0];

  const emitSelection = (
    project: WorkspaceProject,
    envId: string | undefined,
    slotId: string | undefined,
  ) => {
    const env = envId ? project.environments.find((item) => item.envId === envId) : undefined;
    const slot = slotId ? project.slots.find((item) => item.slotId === slotId) : undefined;
    const next: ProjectSelectionValue = { projectId: project.projectId };
    if (env) {
      next.envId = env.envId;
      if (env.connectionId) next.connectionId = env.connectionId;
    }
    if (slot) {
      next.slotId = slot.slotId;
      const mappedCwd = env?.slotPaths?.[slot.slotId];
      if (mappedCwd) next.cwd = mappedCwd;
    }
    onChange(next);
  };

  return (
    <div className="project-selector-group">
      <div className="project-selector-row">
        {projects.length > 0 ? (
          <select
            name="projectId"
            aria-label={t('Project')}
            className="project-selector-select"
            value={selectedProject?.projectId ?? ''}
            disabled={disabled || saving}
            onChange={(event) => {
              const nextProjectId = event.target.value;
              if (!nextProjectId) {
                onChange({});
                return;
              }
              const nextProject = projects.find((project) => project.projectId === nextProjectId);
              if (!nextProject) {
                onChange({});
                return;
              }
              const defaultEnvId = nextProject.defaultEnvId ?? nextProject.environments[0]?.envId;
              const defaultSlotId = nextProject.defaultSlotId || nextProject.slots[0]?.slotId;
              emitSelection(nextProject, defaultEnvId, defaultSlotId);
            }}
          >
            <option value="">{t('Standalone session (no project)')}</option>
            {projects.map((project) => (
              <option key={project.projectId} value={project.projectId}>
                {project.name}
              </option>
            ))}
          </select>
        ) : null}

        {allowCreate ? (
          <button
            type="button"
            className="project-selector-toggle-btn"
            disabled={disabled || saving}
            onClick={() => {
              setCreatingOpen((prev) => !prev);
              setCreateError('');
            }}
          >
            {creatingOpen ? t('Cancel') : `+ ${t('New project')}`}
          </button>
        ) : null}
      </div>

      {creatingOpen ? (
        <div className="project-selector-quick-create">
          <input
            type="text"
            name="newProjectName"
            className="project-selector-input"
            placeholder={t('Project name')}
            aria-label={t('Project name')}
            value={newName}
            disabled={saving}
            onChange={(e) => setNewName(e.target.value)}
          />
          <input
            type="text"
            name="newProjectWorkspacePath"
            className="project-selector-input"
            placeholder={t('Workspace directory path')}
            aria-label={t('Workspace directory path')}
            value={newPath}
            disabled={saving}
            onChange={(e) => setNewPath(e.target.value)}
          />
          {createError ? <p role="alert" className="project-selector-error">{createError}</p> : null}
          <button
            type="button"
            className="project-selector-create-btn"
            disabled={saving || !newName.trim()}
            onClick={() => { void handleQuickCreate(); }}
          >
            {saving ? t('Creating project…') : t('Create project')}
          </button>
        </div>
      ) : null}

      {selectedProject && environments.length > 0 ? (
        <select
          name="projectEnvironmentId"
          aria-label={t('Environment')}
          className="project-selector-select"
          value={selectedEnv?.envId ?? ''}
          disabled={disabled}
          onChange={(event) => {
            emitSelection(selectedProject, event.target.value || undefined, selectedSlot?.slotId);
          }}
        >
          {environments.map((env) => (
            <option key={env.envId} value={env.envId}>
              {env.label}
            </option>
          ))}
        </select>
      ) : null}

      {selectedProject && slots.length > 0 ? (
        <select
          name="projectSlotId"
          aria-label={t('Directory slot')}
          className="project-selector-select"
          value={selectedSlot?.slotId ?? ''}
          disabled={disabled}
          onChange={(event) => {
            emitSelection(selectedProject, selectedEnv?.envId, event.target.value || undefined);
          }}
        >
          {slots.map((slot) => (
            <option key={slot.slotId} value={slot.slotId}>
              {slot.readOnly ? `${slot.label} (${t('Read-only')})` : slot.label}
            </option>
          ))}
        </select>
      ) : null}
    </div>
  );
}
