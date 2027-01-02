import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { getActiveFederatedBinding, rewriteFederatedApiPath, withFederatedBinding } from './federated-scope.js';
import { isSourceMediaUrl } from './source-preview.js';

test('rewriteFederatedApiPath prefixes API paths once and leaves auth/federation paths alone', () => {
  const once = rewriteFederatedApiPath('/api/hub/v1/sessions/local%3Aabc/messages?limit=160', 'peer-hub-a');
  assert.equal(once, '/api/hub/v1/federation/proxy/peer-hub-a/api/hub/v1/sessions/local%3Aabc/messages?limit=160');
  assert.equal(rewriteFederatedApiPath(once, 'peer-hub-a'), once);
  assert.equal(rewriteFederatedApiPath('/api/auth/login', 'peer-hub-a'), '/api/auth/login');
  assert.equal(rewriteFederatedApiPath('/api/hub/v1/federation/mounts', 'peer-hub-a'), '/api/hub/v1/federation/mounts');
});

test('withFederatedBinding restores previous binding on return and throw', () => {
  assert.equal(getActiveFederatedBinding(), undefined);
  const value = withFederatedBinding('peer-a', () => {
    assert.equal(getActiveFederatedBinding(), 'peer-a');
    return withFederatedBinding('peer-b', () => {
      assert.equal(getActiveFederatedBinding(), 'peer-b');
      return 42;
    });
  });
  assert.equal(value, 42);
  assert.equal(getActiveFederatedBinding(), undefined);
  assert.throws(() => withFederatedBinding('peer-err', () => { throw new Error('boom'); }), /boom/);
  assert.equal(getActiveFederatedBinding(), undefined);
});

test('api.ts captures federated binding synchronously across historyReads, readJson, rawResponse, and json', () => {
  const source = readFileSync('src/api.ts', 'utf8');
  assert.match(source, /sessionMessages: async[\s\S]{0,450}const federatedBinding = getActiveFederatedBinding\(\);[\s\S]{0,450}const path = rewriteFederatedApiPath\(rawPath, federatedBinding\);/);
  assert.match(source, /return withFederatedBinding\(federatedBinding, \(\) => readJson<MessagePage>\(path,/);
  assert.match(source, /async function readJson<T>[\s\S]{0,450}const federatedBinding = getActiveFederatedBinding\(\);/);
  assert.match(source, /async function rawResponse<T>[\s\S]{0,450}const federatedBinding = getActiveFederatedBinding\(\);/);
  assert.match(source, /export async function json<T>[\s\S]{0,450}const federatedBinding = getActiveFederatedBinding\(\);/);
  assert.match(source, /const federated = Boolean\(federatedBinding\) \|\| targetPath\.startsWith\('\/api\/hub\/v1\/federation\/proxy\/'\);/);
});

test('FederatedSessionsHost avoids unstable t() polling loop, uses non-aborting poll triggers, and keeps ResizeObserver scroll sync', () => {
  const source = readFileSync('src/components/FederatedSessionsHost.tsx', 'utf8');
  assert.match(source, /\}, \[api, session\.sessionKey, running\]\);/);
  assert.match(source, /triggerPollRef\.current/);
  assert.match(source, /mergeOptimisticMessages/);
  assert.match(source, /invalidateSessionMessagesCache/);
  assert.match(source, /useChatAutoScroll\(/);
  assert.match(source, /key=\{`\$\{binding\}:\$\{session\.sessionKey\}`\}/);
});

test('messages.tsx enables SourcePreviewApprovalBar and deferred approvals inside federated multi-session panes', () => {
  const source = readFileSync('src/components/messages.tsx', 'utf8');
  assert.match(source, /const hasApprovableSources = !isUser && \(!remote \|\| !!fedBinding\)/);
  assert.match(source, /<SourceReferencePreview reference=\{reference\} media=\{item\} className=\{style\} deferApproval=\{Boolean\(fedBinding\)\}>/);
});

test('isSourceMediaUrl allows federated proxy media URLs while blocking traversal', () => {
  const hash = 'a'.repeat(64);
  assert.equal(isSourceMediaUrl(`/api/hub/v1/federation/proxy/peer-hub-a/api/hub/v1/sessions/local%3Aabc/messages/m1/media/${hash}`), true);
  assert.equal(isSourceMediaUrl(`/api/hub/v1/federation/proxy/peer-hub-a/api/hub/v1/sessions/../messages/m1/media/${hash}`), false);
});

test('federated source previews, approval bar, and file change record route through proxy binding', () => {
  const previewSrc = readFileSync('src/components/SourceReferencePreviewContent.tsx', 'utf8');
  assert.match(previewSrc, /useFederatedBinding/);
  assert.match(previewSrc, /rewriteFederatedApiPath\(props\.media\.url, fedBinding\)/);
  assert.match(previewSrc, /media\.url\.startsWith\('\/api\/hub\/v1\/federation\/proxy\/'\)/);

  const barSrc = readFileSync('src/components/SourcePreviewApprovalBar.tsx', 'utf8');
  assert.match(barSrc, /useFederatedBinding/);
  assert.match(barSrc, /rewriteFederatedApiPath\(item\.url, fedBinding\)/);
  assert.match(barSrc, /resolvedUrl\.startsWith\('\/api\/hub\/v1\/federation\/proxy\/'\)/);

  const changeSrc = readFileSync('src/components/FileChangeRecord.tsx', 'utf8');
  assert.match(changeSrc, /useScopedApi/);

  const hostSrc = readFileSync('src/components/FederatedSessionsHost.tsx', 'utf8');
  assert.match(hostSrc, /err instanceof ApiResponseError[\s\S]{0,400}\$\{base\}\$\{detail\}/);

  const hubSrc = readFileSync('src/components/WorkspaceSessionHub.tsx', 'utf8');
  assert.doesNotMatch(hubSrc, /federatedBinding \? \[\] : buildHubSessionGroups/);
  const viewSrc = readFileSync('src/components/SessionWorkspaceView.tsx', 'utf8');
  assert.match(viewSrc, /<LocalWorkspacePreferencesProvider[\s\S]{0,400}<WorkspaceSessionHub[\s\S]{0,400}onCardConfigChange=/);
  assert.match(hostSrc, /SessionInputMap/);
  assert.match(hostSrc, /SessionContextTokenPill/);
  assert.match(hostSrc, /RemoteRunStatus/);
  assert.match(hostSrc, /newer-messages-pill/);
  const composerSrc = readFileSync('src/components/FederatedNativeComposer.tsx', 'utf8');
  assert.match(composerSrc, /getSpeechRecognitionConstructor/);
  assert.match(composerSrc, /<Mic size=\{18\}/);
});

test('remote federated and mounted views render live trailing toolGroup timelines', () => {
  const hostSrc = readFileSync('src/components/FederatedSessionsHost.tsx', 'utf8');
  assert.match(hostSrc, /item\.kind === 'toolGroup'[\s\S]{0,160}<DesktopToolTimeline/);
  assert.match(hostSrc, /function messagesSignature\(/);

  const mountedSrc = readFileSync('src/components/MountedTranscript.tsx', 'utf8');
  assert.match(mountedSrc, /item\.kind === 'toolGroup'[\s\S]{0,160}<DesktopToolTimeline/);
});

test('FederatedSessionsHost supports paginated older history loading and preserves prepended pages across live polls', () => {
  const hostSrc = readFileSync('src/components/FederatedSessionsHost.tsx', 'utf8');
  assert.match(hostSrc, /useMessageHistory\(/);
  assert.match(hostSrc, /refreshHistory\(/);
  assert.match(hostSrc, /prependHistory\(/);
  assert.match(hostSrc, /history-load-more-btn/);
  assert.match(hostSrc, /data-message-search-id=\{item\.message\.id\}/);
  assert.match(hostSrc, /api\.sessionMessages\(\s*session\.sessionKey,\s*FEDERATED_HISTORY_PAGE_SIZE,\s*signal,\s*before,/);
});

test('FederatedSessionsHost renders RemoteSessionControls for model/rename/tokens/files/skills/search parity', () => {
  const hostSrc = readFileSync('src/components/FederatedSessionsHost.tsx', 'utf8');
  assert.match(hostSrc, /<RemoteSessionControls/);
  assert.match(hostSrc, /api\.hubConnections\(/);
  assert.match(hostSrc, /onRefreshSessions=/);
  const controlsSrc = readFileSync('src/components/RemoteSessionControls.tsx', 'utf8');
  assert.match(controlsSrc, /api\.runtimeModels\(/);
  assert.match(controlsSrc, /api\.updateSettings\(/);
  assert.match(controlsSrc, /api\.sessionTokenUsage\(/);
  assert.match(controlsSrc, /api\.sessionFiles\(/);
  assert.match(controlsSrc, /api\.sessionSkills\(/);
  assert.match(controlsSrc, /RUNTIME_NAMES/);
  assert.match(controlsSrc, /extractFileEntries/);
  assert.match(controlsSrc, /summarizeTokenUsage/);
  assert.doesNotMatch(controlsSrc, /catch \(err\) \{\s*if \(!controller\.signal\.aborted\) \{\s*if \(err instanceof ApiResponseError && err\.status === 403\) \{\s*setWriteForbidden\(true\)/);

  const mountedSrc = readFileSync('src/components/MountedSessionControls.tsx', 'utf8');
  assert.match(mountedSrc, /extractFileEntries|FileEntriesListView/);
  assert.match(mountedSrc, /summarizeTokenUsage|TokenUsageSummaryView/);
  assert.match(mountedSrc, /AnchoredPanel/);
  assert.match(mountedSrc, /PaneStatusControls/);
  assert.match(mountedSrc, /SDK_RUNTIMES/);
  assert.match(controlsSrc, /AnchoredPanel/);
  assert.match(controlsSrc, /PaneStatusControls/);
  assert.match(controlsSrc, /sessionRuntimeUi/);
  assert.match(controlsSrc, /supportsThinking = !ui\.sdk && !ui\.configuredModel/);
  const hubSrc = readFileSync('src/components/WorkspaceSessionHub.tsx', 'utf8');
  assert.match(hubSrc, /activeMounted \? \(\s*<PaneToolbarScope/);

  const inboxSrc = readFileSync('src/components/FloatingShareInbox.tsx', 'utf8');
  assert.match(inboxSrc, /if \(visible\.length === 0\) return null/);
});

test('source preview approval bar and inline preview preserve scroll anchor and coalesce updates', () => {
  const barSrc = readFileSync('src/components/SourcePreviewApprovalBar.tsx', 'utf8');
  assert.match(barSrc, /agentopsdeck:preserve-scroll-anchor/);
  assert.match(barSrc, /requestAnimationFrame/);
  assert.match(barSrc, /APPROVAL_CONCURRENCY/);
  assert.match(barSrc, /frozenPending/);

  const previewSrc = readFileSync('src/components/SourceReferencePreviewContent.tsx', 'utf8');
  assert.match(previewSrc, /agentopsdeck:preserve-scroll-anchor/);
  assert.match(previewSrc, /preserveScrollAnchor/);
});

test('scheduled message popover renders in top-layer AnchoredPanel above composer', () => {
  const scheduledSrc = readFileSync('src/components/ScheduledMessageControls.tsx', 'utf8');
  assert.match(scheduledSrc, /import\('\.\/ScheduledMessagePopover'\)/);
  const popoverSrc = readFileSync('src/components/ScheduledMessagePopover.tsx', 'utf8');
  assert.match(popoverSrc, /import \{ AnchoredPanel \} from '\.\/AnchoredPanel'/);
  assert.match(popoverSrc, /placement="above"/);
  assert.doesNotMatch(popoverSrc, /absolute bottom-full right-0/);
  const anchoredSrc = readFileSync('src/components/AnchoredPanel.tsx', 'utf8');
  assert.match(anchoredSrc, /placement\?: 'below' \| 'above'/);
});
