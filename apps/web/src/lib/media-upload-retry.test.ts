import assert from "node:assert/strict";
import test from "node:test";
import { MEDIA_UPLOAD_TIMEOUT_MS, setRecoveryScope } from "../api.js";

test("media message upload retries with same idempotencyKey when timed out and receipt confirms 404", async (t) => {
  const oldWindow = globalThis.window;
  const oldFetch = globalThis.fetch;
  const oldCustomEvent = globalThis.CustomEvent;
  const storage = new Map<string, string>();
  const seenTimeouts: number[] = [];
  let postAttempts = 0;
  let receiptChecks = 0;
  const seenKeys: string[] = [];

  Object.assign(globalThis, {
    window: {
      setTimeout(fn: () => void, ms?: number) {
        if (typeof ms === "number") seenTimeouts.push(ms);
        // Immediately fire retry backoff timer (1200ms), keep fetch timeout timers pending.
        if (ms === 1200 || ms === 2400) {
          queueMicrotask(fn);
          return 1;
        }
        return setTimeout(fn, ms);
      },
      clearTimeout,
      addEventListener() {},
      dispatchEvent() {},
      location: { hostname: "example.invalid", protocol: "https:" },
      localStorage: { getItem: () => null, setItem() {} },
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); },
      },
    },
    CustomEvent: class { constructor(readonly type: string) {} },
  });
  t.after(() => {
    setRecoveryScope(undefined);
    Object.assign(globalThis, { window: oldWindow, fetch: oldFetch, CustomEvent: oldCustomEvent });
  });

  setRecoveryScope("a".repeat(64));
  const { sendMessageWithRecovery } = await import("./message-submission.js");

  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === "POST" && path.endsWith("/messages")) {
      postAttempts += 1;
      const body = JSON.parse(String(init.body));
      seenKeys.push(body.idempotencyKey);
      if (postAttempts === 1) {
        throw new Error("Request timed out. The backend will keep running; refresh in a moment.");
      }
      return Response.json({ status: "queued", command: { key: body.idempotencyKey, state: "accepted" } });
    }
    if (path.includes("/commands/")) {
      receiptChecks += 1;
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const media = [{
    type: "image" as const,
    name: "screen.webp",
    mimeType: "image/webp",
    size: 16,
    dataUrl: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
  }];

  const response = await sendMessageWithRecovery("connector:session-1", "check image", "web-only", media, "media-retry-key-1");
  assert.equal(response.status, "queued");
  assert.equal(postAttempts, 2);
  assert.equal(receiptChecks, 1);
  assert.deepEqual(seenKeys, ["media-retry-key-1", "media-retry-key-1"]);
  assert.ok(seenTimeouts.includes(MEDIA_UPLOAD_TIMEOUT_MS), "media upload must use relaxed MEDIA_UPLOAD_TIMEOUT_MS");
});

test("media message upload does NOT retry when receipt check returns 503 instead of 404", async (t) => {
  const oldWindow = globalThis.window;
  const oldFetch = globalThis.fetch;
  const oldCustomEvent = globalThis.CustomEvent;
  const storage = new Map<string, string>();
  let postAttempts = 0;

  Object.assign(globalThis, {
    window: {
      setTimeout,
      clearTimeout,
      addEventListener() {},
      dispatchEvent() {},
      location: { hostname: "example.invalid", protocol: "https:" },
      localStorage: { getItem: () => null, setItem() {} },
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); },
      },
    },
    CustomEvent: class { constructor(readonly type: string) {} },
  });
  t.after(() => {
    setRecoveryScope(undefined);
    Object.assign(globalThis, { window: oldWindow, fetch: oldFetch, CustomEvent: oldCustomEvent });
  });

  setRecoveryScope("b".repeat(64));
  const { sendMessageWithRecovery } = await import("./message-submission.js");

  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === "POST" && path.endsWith("/messages")) {
      postAttempts += 1;
      throw new Error("Request timed out. The backend will keep running; refresh in a moment.");
    }
    if (path.includes("/commands/")) {
      return Response.json({ error: "Service unavailable" }, { status: 503 });
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const media = [{
    type: "image" as const,
    name: "screen.webp",
    mimeType: "image/webp",
    size: 16,
    dataUrl: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
  }];

  await assert.rejects(
    () => sendMessageWithRecovery("connector:session-2", "check image", "web-only", media, "media-no-retry-503"),
    /Delivery outcome unknown/,
  );
  assert.equal(postAttempts, 1);
});
