import assert from 'node:assert/strict';
import test from 'node:test';
import { CONNECTOR_PROTOCOL, CONNECTOR_PROTOCOL_HEADER, type ChatMessage } from '@agentopsdeck/shared';
import { ConnectorClient } from './connector-client.js';
import { encodeHubSessionId } from './session-id.js';
import { projectMessageMedia, rewriteWrappedSessionArtifactLinks } from './message-projection.js';

test('rewriteWrappedSessionArtifactLinks rewrites agent-written /api/artifacts/<id> and https://<host>/api/artifacts/<id> links to the session Hub media proxy URL', () => {
  const remoteSessionKey = 'codex:01a22008-54bd-7611-a16a-bb2d8e89c819';
  const hubSessionId = encodeHubSessionId('win-82', remoteSessionKey);
  const sessionPath = `/api/hub/v1/sessions/${encodeURIComponent(hubSessionId)}`;
  const artifactId = '9ffdcaf559be8f22776577c3a118a0a5';
  const unknownArtifactId = '11111111111111111111111111111111';

  const ownerRaw: ChatMessage = {
    id: `${remoteSessionKey}:codex-item-52`,
    sessionKey: remoteSessionKey,
    role: 'assistant',
    text: 'APK build ready.',
    createdAt: 1,
    media: [{
      type: 'file',
      name: 'vibe-coding.apk',
      url: `/api/artifacts/${artifactId}`,
      mimeType: 'application/octet-stream',
      size: 39_205_341,
    }],
  };
  const projectedMedia = projectMessageMedia(ownerRaw, remoteSessionKey, sessionPath)!;
  const ownerWrapped: ChatMessage = {
    ...ownerRaw,
    sessionKey: hubSessionId,
    media: projectedMedia,
  };
  const expectedProxyUrl = projectedMedia[0]!.url;

  const followUp1: ChatMessage = {
    id: `${remoteSessionKey}:codex-item-53`,
    sessionKey: hubSessionId,
    role: 'assistant',
    text: `Download link: https://aod.example.test/api/artifacts/${artifactId} and [APK](/api/artifacts/${artifactId.toUpperCase()}) plus untouched https://aod.example.test/api/artifacts/${unknownArtifactId}`,
    createdAt: 2,
  };
  const userMsg: ChatMessage = {
    id: `${remoteSessionKey}:user-1`,
    sessionKey: hubSessionId,
    role: 'user',
    text: `Why did https://aod.example.test/api/artifacts/${artifactId} fail?`,
    createdAt: 3,
  };

  const rewritten = rewriteWrappedSessionArtifactLinks([ownerWrapped, followUp1, userMsg]);
  assert.equal(
    rewritten[1]!.text,
    `Download link: ${expectedProxyUrl} and [APK](${expectedProxyUrl}) plus untouched https://aod.example.test/api/artifacts/${unknownArtifactId}`,
  );
  assert.equal(rewritten[2]!.text, userMsg.text, 'user messages must never be rewritten');
});

test('ConnectorClient.sessionMedia streams artifacts larger than 64 MiB up to 512 MiB and rejects >512 MiB headers', async () => {
  const hundredMb = 100 * 1024 * 1024;
  const overLimit = 512 * 1024 * 1024 + 1;

  const clientOk = new ConnectorClient('http://connector.invalid', 'synthetic-token', async request => {
    const range = request.headers.get('range');
    assert.equal(range, 'bytes=0-3');
    return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
      status: 206,
      headers: {
        [CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOL.max),
        'content-type': 'application/octet-stream',
        'content-length': '4',
        'content-range': `bytes 0-3/${hundredMb}`,
        'accept-ranges': 'bytes',
      },
    });
  });

  const res206 = await clientOk.sessionMedia('codex:s', 'm1', 'a'.repeat(64), undefined, undefined, 'bytes=0-3');
  assert.equal(res206.status, 206);
  assert.deepEqual(new Uint8Array(await res206.arrayBuffer()), new Uint8Array([0x50, 0x4b, 0x03, 0x04]));

  const clientTooBig = new ConnectorClient('http://connector.invalid', 'synthetic-token', async () => {
    return new Response('x', {
      status: 200,
      headers: {
        [CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOL.max),
        'content-type': 'application/octet-stream',
        'content-length': String(overLimit),
      },
    });
  });

  await assert.rejects(
    clientTooBig.sessionMedia('codex:s', 'm1', 'a'.repeat(64)),
    /Invalid Connector media response/,
  );
});
