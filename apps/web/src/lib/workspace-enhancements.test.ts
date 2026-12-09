import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { SessionSummary } from '@agentopsdeck/shared';
import { validPane, openResourcePane, emptyWorkspace } from './workspace-layout.js';
import { fileCardPaneResource } from './workspace-file-card-pane.js';
import { splitToolNameAndTarget, toolVariantFromLabel } from './tool-timeline.js';
import { parseToolDetail } from './tool-detail-format.js';
import { sessionCumulativeTokenMetrics } from './session-token-metrics.js';
import {
  AntigravityQuotaPulseTracker,
  isAntigravitySession,
  readAntigravityQuotaFxEnabled,
  writeAntigravityQuotaFxEnabled,
} from './antigravity-quota-fx.js';

test('session-hub multi-session switcher pane validates, opens, and skips file-card binding', async () => {
  const pane = { id: 'hub-1', kind: 'session-hub' as const, resourceId: randomUUID() };
  assert.equal(validPane(pane), true);
  assert.equal(validPane({ id: 'hub-bad', kind: 'session-hub', resourceId: 'not-a-uuid' }), false);
  assert.equal(await fileCardPaneResource(pane), undefined);

  const layout = openResourcePane(emptyWorkspace(), pane, 1280, 800);
  assert.equal(layout.panes.some(p => p.kind === 'session-hub' && p.id === 'hub-1'), true);
});

test('orchestration-stage pane validates, opens, and skips file-card binding', async () => {
  const pane = { id: 'orch-stage-1', kind: 'orchestration-stage' as const, resourceId: randomUUID() };
  assert.equal(validPane(pane), true);
  assert.equal(validPane({ id: 'orch-stage-bad', kind: 'orchestration-stage', resourceId: 'not-a-uuid' }), false);
  assert.equal(await fileCardPaneResource(pane), undefined);

  const layout = openResourcePane(emptyWorkspace(), pane, 1440, 900);
  assert.equal(layout.panes.some(p => p.kind === 'orchestration-stage' && p.id === 'orch-stage-1'), true);
});

test('splitToolNameAndTarget and toolVariantFromLabel classify Antigravity read/edit/git/command/subagent tools', () => {
  assert.deepEqual(splitToolNameAndTarget('read_file:App.tsx'), { name: 'read_file', target: 'App.tsx' });
  assert.deepEqual(splitToolNameAndTarget('edit_file:sdk-runtime.ts'), { name: 'edit_file', target: 'sdk-runtime.ts' });
  assert.deepEqual(splitToolNameAndTarget('commandExecution'), { name: 'commandExecution' });

  assert.equal(toolVariantFromLabel('read_file:App.tsx'), 'file');
  assert.equal(toolVariantFromLabel('edit_file:sdk-runtime.ts'), 'file');
  assert.equal(toolVariantFromLabel('write_file:new.ts'), 'file');
  assert.equal(toolVariantFromLabel('search_files'), 'file');
  assert.equal(toolVariantFromLabel('git'), 'git');
  assert.equal(toolVariantFromLabel('commandExecution'), 'exec');
  assert.equal(toolVariantFromLabel('web_fetch'), 'http');
  assert.equal(toolVariantFromLabel('spawn_agent'), 'subagent');
});

test('parseToolDetail parses Antigravity structured edit diff output into a diff block', () => {
  const raw = [
    '[tool edit_file]',
    'Tool input:',
    '```json',
    '{"path":"apps/web/src/App.tsx"}',
    '```',
    '',
    '[tool edit_file]',
    'status: completed',
    'output:',
    '--- apps/web/src/App.tsx',
    '+++ apps/web/src/App.tsx',
    '- const oldVal = 1;',
    '+ const newVal = 2;',
  ].join('\n');
  const parsed = parseToolDetail(raw);
  assert.equal(parsed.kind, 'structured');
  assert.equal(parsed.toolName, 'edit_file');
  assert.equal(parsed.status?.tone, 'success');
  assert.equal(parsed.output?.kind, 'diff');
  if (parsed.output?.kind === 'diff') {
    assert.ok(parsed.output.lines.some(line => line.kind === 'remove' && line.text.includes('oldVal')));
    assert.ok(parsed.output.lines.some(line => line.kind === 'add' && line.text.includes('newVal')));
  }
});

test('sessionCumulativeTokenMetrics reports exact Antigravity lifetime usage independently from last-turn usage', () => {
  const session: SessionSummary = {
    sessionKey: 'antigravity:s1',
    agentId: 'antigravity',
    source: 'antigravity',
    title: 'AGY',
    status: 'idle',
    inputTokens: 12000,
    outputTokens: 3400,
    totalTokens: 15400,
    nativeUsage: { scope: 'last-turn', inputTokens: 800, outputTokens: 200 },
  };
  const cumulative = sessionCumulativeTokenMetrics(session);
  assert.equal(cumulative.hasCumulative, true);
  assert.equal(cumulative.totalValue, 15400);
  assert.equal(cumulative.input, (12000).toLocaleString());
  assert.equal(cumulative.output, (3400).toLocaleString());
  assert.equal(cumulative.total, (15400).toLocaleString());
});

test('Antigravity quota flow animation preference toggles cleanly', () => {
  const store = new Map<string, string>();
  const original = (globalThis as { localStorage?: Storage }).localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    },
  });
  try {
    assert.equal(readAntigravityQuotaFxEnabled(), true);
    writeAntigravityQuotaFxEnabled(false);
    assert.equal(readAntigravityQuotaFxEnabled(), false);
    writeAntigravityQuotaFxEnabled(true);
    assert.equal(readAntigravityQuotaFxEnabled(), true);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: original });
    else delete (globalThis as { localStorage?: Storage }).localStorage;
  }
});

test('Notebook caption integration, double-click rename, and Git status settings/refresh intervals are wired', () => {
  const baseUrl = `file://${process.cwd()}/`;
  const fileLinksSrc = readFileSync(new URL('src/components/WorkspaceFileLinks.tsx', baseUrl), 'utf8');
  assert.equal(fileLinksSrc.includes('workspace-cobound-bar--caption'), true);
  assert.equal(fileLinksSrc.includes("pane.kind === 'notebook'"), true);

  const notebookSrc = readFileSync(new URL('src/components/SessionNotebook.tsx', baseUrl), 'utf8');
  assert.equal(notebookSrc.includes('notebook-caption-title'), true);
  assert.equal(notebookSrc.includes('onDoubleClick'), true);

  const gitSrc = readFileSync(new URL('src/components/GitRepoStatusPanel.tsx', baseUrl), 'utf8');
  assert.equal(gitSrc.includes('Repository settings'), true);
  assert.equal(gitSrc.includes('GIT_REPO_AUTH_REFRESH_INTERVAL_MS = 5 * 60_000'), true);
  assert.equal(gitSrc.includes('GIT_REPO_PUBLIC_REFRESH_INTERVAL_MS = 10 * 60_000'), true);
});

test('AntigravityQuotaPulseTracker skips initial load/older history and emits on live sliding-window updates', () => {
  assert.equal(isAntigravitySession({ sessionKey: 'antigravity:s1' }), true);
  assert.equal(isAntigravitySession({ sessionKey: 'hub:dev:antigravity:s1' }), true);
  assert.equal(isAntigravitySession({ sessionKey: 'hub:dev:abc', sessionRef: { runtimeId: 'antigravity' } }), true);
  assert.equal(isAntigravitySession({ sessionKey: 'codex:s1', agentId: 'codex', source: 'codex' }), false);

  const tracker = new AntigravityQuotaPulseTracker();
  // Initial mount while loading=true and messages=[] must not seed or emit.
  assert.deepEqual(tracker.observe('antigravity:s1', [], true), []);

  // Initial hydration of an 80-message history window must not emit a spurious refresh pulse.
  const initialWindow = Array.from({ length: 80 }, (_, idx) => (
    idx % 2 === 0
      ? { id: `t-${idx}`, role: 'tool', toolPhase: 'result', toolCallId: `tc-${idx}`, text: '' }
      : { id: `a-${idx}`, role: 'assistant', text: `Reply ${idx}` }
  ));
  assert.deepEqual(tracker.observe('antigravity:s1', initialWindow, false), []);

  // Prepending older history via scroll-up pagination must not emit pulses.
  const withOlder = [
    { id: 'old-tool', role: 'tool', toolPhase: 'result', toolCallId: 'tc-old', text: '' },
    { id: 'old-msg', role: 'assistant', text: 'Older reply' },
    ...initialWindow,
  ];
  assert.deepEqual(tracker.observe('antigravity:s1', withOlder, false), []);

  // Sliding window drops 2 oldest items and appends 1 new tool result + 1 new assistant reply
  // (total count stays identical at 80) -> MUST emit both 'tool' and 'message'.
  const slidWindow = [
    ...initialWindow.slice(2),
    { id: 't-80', role: 'tool', toolPhase: 'result', toolCallId: 'tc-80', text: '' },
    { id: 'a-81', role: 'assistant', text: 'Fresh live reply' },
  ];
  assert.deepEqual(tracker.observe('antigravity:s1', slidWindow, false), ['tool', 'message']);

  // Re-observing the same messages does not duplicate pulses.
  assert.deepEqual(tracker.observe('antigravity:s1', slidWindow, false), []);
});

test('formatQuotaResetRelative formats intuitive relative durations across days, hours, minutes and imminent resets', async () => {
  const { formatQuotaResetRelative } = await import('./antigravity-quota.js');
  const { ensureChineseLoaded, translate } = await import('./i18n.js');
  await ensureChineseLoaded();
  const tEn = (k: string, p?: Record<string, string | number>) => translate(k, 'en', p);
  const tZh = (k: string, p?: Record<string, string | number>) => translate(k, 'zh-CN', p);
  const now = 1_700_000_000_000;

  assert.equal(formatQuotaResetRelative(now - 5_000, now, tEn), 'Resetting soon');
  assert.equal(formatQuotaResetRelative(now - 5_000, now, tZh), '即将重置');
  assert.equal(formatQuotaResetRelative(now + 30_000, now, tEn), 'In less than 1 min');
  assert.equal(formatQuotaResetRelative(now + 30_000, now, tZh), '1 分钟内');
  assert.equal(formatQuotaResetRelative(now + 45 * 60_000, now, tEn), 'In 45m');
  assert.equal(formatQuotaResetRelative(now + 45 * 60_000, now, tZh), '45 分钟后');
  assert.equal(formatQuotaResetRelative(now + (5 * 60 + 20) * 60_000, now, tEn), 'In 5h 20m');
  assert.equal(formatQuotaResetRelative(now + (5 * 60 + 20) * 60_000, now, tZh), '5 小时 20 分钟后');
  assert.equal(formatQuotaResetRelative(now + (3 * 24 + 4) * 3_600_000, now, tEn), 'In 3d 4h');
  assert.equal(formatQuotaResetRelative(now + (3 * 24 + 4) * 3_600_000, now, tZh), '3 天 4 小时后');
});

test('Code block copy button, Git inline refresh, InputMap, and Antigravity subagent companion are wired', () => {
  const baseUrl = `file://${process.cwd()}/`;
  const messagesSrc = readFileSync(new URL('src/components/messages.tsx', baseUrl), 'utf8');
  assert.equal(messagesSrc.includes('MarkdownCodeBlock'), true);
  assert.equal(messagesSrc.includes('markdown-code-copy-btn'), true);

  const gitSrc = readFileSync(new URL('src/components/GitRepoStatusPanel.tsx', baseUrl), 'utf8');
  assert.equal(gitSrc.includes('git-repo-inline-refresh'), true);
  assert.equal(gitSrc.includes('triggerManualRefresh'), true);

  const mainSrc = readFileSync(new URL('src/main.tsx', baseUrl), 'utf8');
  assert.equal(mainSrc.includes('SessionInputMap'), true);
  assert.equal(mainSrc.includes('reconcileCompactNoticeState'), true);
  assert.equal(mainSrc.includes('baselineMessageIds'), true);

  const companionSrc = readFileSync(new URL('src/components/WorkspaceSubagentCompanion.tsx', baseUrl), 'utf8');
  assert.equal(companionSrc.includes('is-antigravity'), true);
});

test('Left session selector panel is deprecated and hidden; co-bound sessions integrate into top-right caption; session hub registers visibility', () => {
  const baseUrl = `file://${process.cwd()}/`;
  const mainSrc = readFileSync(new URL('src/main.tsx', baseUrl), 'utf8');
  assert.equal(mainSrc.includes('const LEGACY_SESSION_RAIL_ENABLED: boolean = false;'), true);
  assert.equal(mainSrc.includes('options?.active ?? (activePaneKey === session.sessionKey)'), true);

  const railSrc = readFileSync(new URL('src/components/SessionRail.tsx', baseUrl), 'utf8');
  assert.equal(railSrc.includes('@deprecated'), true);

  const fileLinksSrc = readFileSync(new URL('src/components/WorkspaceFileLinks.tsx', baseUrl), 'utf8');
  assert.equal(fileLinksSrc.includes('<PaneToolbar>'), true);
  assert.equal(fileLinksSrc.includes('data-caption-priority={isCaptionIntegrated ? 75 : undefined}'), true);

  const notebookSrc = readFileSync(new URL('src/components/SessionNotebook.tsx', baseUrl), 'utf8');
  assert.equal(notebookSrc.includes("closest('.session-workspace-pane, .os-desktop-window')"), true);

  const hubSrc = readFileSync(new URL('src/components/WorkspaceSessionHub.tsx', baseUrl), 'utf8');
  assert.equal(hubSrc.includes('useVisibleSessions(visible && activeSession ? [activeSession.sessionKey] : [])'), true);
  assert.equal(hubSrc.includes('renderPane(session, { active })'), true);

  const workspaceViewSrc = readFileSync(new URL('src/components/SessionWorkspaceView.tsx', baseUrl), 'utf8');
  assert.equal(workspaceViewSrc.includes('handleHubActiveSessionChange'), true);
  assert.equal(workspaceViewSrc.includes('onActiveSessionChange={sessionKey => handleHubActiveSessionChange(pane.id, sessionKey)}'), true);
  assert.equal(workspaceViewSrc.includes('if (visible.length < 2 && visible[0]?.session) return;'), false);
  assert.equal(workspaceViewSrc.includes('visible.length > 1 || !pane.session'), false);
  assert.equal(workspaceViewSrc.includes('onClearSelection?.()'), true);
  assert.equal(mainSrc.includes('onClearSelection={() => selectSession(undefined)}'), true);

  const usagePanelSrc = readFileSync(new URL('src/components/AntigravityUsagePanel.tsx', baseUrl), 'utf8');
  assert.equal(usagePanelSrc.includes('data-antigravity-quota-guard'), true);
  assert.equal(usagePanelSrc.includes('data-antigravity-quota-guard-trigger'), true);
  assert.equal(usagePanelSrc.includes('guardSettingsOpen'), true);
  assert.equal(usagePanelSrc.includes('updateAntigravityQuotaGuard'), true);
  assert.equal(usagePanelSrc.includes('connectionAntigravityUsage'), true);
  assert.equal(usagePanelSrc.includes('data-antigravity-connector-select'), true);

  const waitBannerSrc = readFileSync(new URL('src/components/AntigravityQuotaWaitBanner.tsx', baseUrl), 'utf8');
  assert.equal(waitBannerSrc.includes("wait.kind === 'weekly_reserve'"), true);

  // Round 2 contracts: hub sidebar grouping & dedicated context menus, history load button, notebook caption CSS, AOD self-update panel
  assert.equal(hubSrc.includes('onContextMenuCapture={handleSidebarContextMenu}'), true);
  assert.equal(hubSrc.includes('data-hub-session-key={session.sessionKey}'), true);
  assert.equal(hubSrc.includes('data-hub-group-id={section.groupId ?? section.id}'), true);
  assert.equal(hubSrc.includes('<SessionOrganizationActions sessionKey={session.sessionKey} />'), true);
  assert.equal(workspaceViewSrc.includes('.workspace-session-hub-list'), true);
  assert.equal(mainSrc.includes('history-load-more-btn'), true);
  assert.equal(mainSrc.includes('LazyAodSelfUpdatePanel'), true);
  assert.equal(mainSrc.includes('data-aod-update-available'), true);
  assert.equal(mainSrc.includes('data-aod-update-badge'), true);

  const selfUpdatePanelSrc = readFileSync(new URL('src/components/AodSelfUpdatePanel.tsx', baseUrl), 'utf8');
  assert.equal(selfUpdatePanelSrc.includes('hasNewReleaseTag'), true);
  assert.equal(selfUpdatePanelSrc.includes('data-new-release-tag'), true);
  assert.equal(selfUpdatePanelSrc.includes('createPortal(dialogNode, document.body)'), true);

  const selfUpdateCssSrc = readFileSync(new URL('src/components/aod-self-update.css', baseUrl), 'utf8');
  assert.equal(selfUpdateCssSrc.includes('margin: auto;'), true);
  assert.equal(selfUpdateCssSrc.includes('max-height: calc(100dvh - 32px);'), true);

  const stylesSrc = readFileSync(new URL('src/styles.css', baseUrl), 'utf8');
  assert.equal(stylesSrc.includes(':not(.workspace-cobound-pill):not(.workspace-cobound-manage-btn)'), true);
  assert.equal(stylesSrc.includes('bottom: -10px;'), false);
  assert.match(stylesSrc, /\.session-workspace-pane \[data-message-bubble\] > \.message-footer \{[\s\S]*?bottom: 4px;/);
});
