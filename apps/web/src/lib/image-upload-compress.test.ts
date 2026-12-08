import assert from "node:assert/strict";
import test from "node:test";
import {
  compressImageUpload,
  computeScaledDimensions,
  estimateDataUrlByteLength,
  IMAGE_COMPRESS_PIXEL_THRESHOLD,
  IMAGE_COMPRESS_TARGET_BYTES,
  IMAGE_COMPRESS_THRESHOLD_BYTES,
  isCompressibleImageMime,
  replaceFileExtension,
} from "./image-upload-compress.js";

test("isCompressibleImageMime selects raster images and skips gif/pdf", () => {
  assert.equal(isCompressibleImageMime("image/png"), true);
  assert.equal(isCompressibleImageMime("image/jpeg"), true);
  assert.equal(isCompressibleImageMime("image/webp"), true);
  assert.equal(isCompressibleImageMime("image/gif"), false);
  assert.equal(isCompressibleImageMime("application/pdf"), false);
});

test("computeScaledDimensions preserves small dimensions and downscales oversized images", () => {
  assert.deepEqual(computeScaledDimensions(1200, 800, 2048), { width: 1200, height: 800, scaled: false });
  assert.deepEqual(computeScaledDimensions(4096, 2048, 2048), { width: 2048, height: 1024, scaled: true });
  assert.deepEqual(computeScaledDimensions(1500, 3000, 1500), { width: 750, height: 1500, scaled: true });
});

test("replaceFileExtension updates extension to match encoded mime type", () => {
  assert.equal(replaceFileExtension("screenshot.png", "image/webp"), "screenshot.webp");
  assert.equal(replaceFileExtension("photo.PNG", "image/jpeg"), "photo.jpg");
  assert.equal(replaceFileExtension("clipboard", "image/webp"), "clipboard.webp");
});

test("estimateDataUrlByteLength accurately measures base64 payload size", () => {
  const bytes = Buffer.from("hello world!", "utf8");
  const dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
  assert.equal(estimateDataUrlByteLength(dataUrl), bytes.length);
});

test("compressImageUpload skips small images without touching bytes", async (t) => {
  const oldFileReader = globalThis.FileReader;
  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((buf) => {
        this.result = `data:${blob.type || "image/png"};base64,${Buffer.from(buf).toString("base64")}`;
        this.onload?.();
      });
    }
  }
  Object.assign(globalThis, { FileReader: FakeFileReader });
  t.after(() => Object.assign(globalThis, { FileReader: oldFileReader }));

  const smallPng = new Blob([new Uint8Array(64)], { type: "image/png" });
  const result = await compressImageUpload(smallPng, "tiny.png", "image/png");
  assert.equal(result.compressed, false);
  assert.equal(result.mimeType, "image/png");
  assert.equal(result.name, "tiny.png");
  assert.equal(result.size, 64);
});

test("compressImageUpload downscales and re-encodes large images when canvas is available", async (t) => {
  const oldFileReader = globalThis.FileReader;
  const oldDocument = globalThis.document;
  const oldCreateImageBitmap = globalThis.createImageBitmap;
  let closed = false;
  let drawnWidth = 0;
  let drawnHeight = 0;
  const compressedBytes = Buffer.alloc(120 * 1024, 7);
  const compressedDataUrl = `data:image/webp;base64,${compressedBytes.toString("base64")}`;

  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((buf) => {
        this.result = `data:image/png;base64,${Buffer.from(buf).toString("base64")}`;
        this.onload?.();
      });
    }
  }
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext() {
      return {
        drawImage(_src: unknown, _x: number, _y: number, width: number, height: number) {
          drawnWidth = width;
          drawnHeight = height;
        },
      };
    },
    toDataURL(mime: string) {
      if (mime === "image/webp") return compressedDataUrl;
      return "data:image/png;base64,AA==";
    },
  };
  Object.assign(globalThis, {
    FileReader: FakeFileReader,
    document: { createElement: () => fakeCanvas },
    createImageBitmap: async () => ({ width: 3840, height: 2160, close: () => { closed = true; } }),
  });
  t.after(() => Object.assign(globalThis, {
    FileReader: oldFileReader,
    document: oldDocument,
    createImageBitmap: oldCreateImageBitmap,
  }));

  const largePng = new Blob([new Uint8Array(IMAGE_COMPRESS_THRESHOLD_BYTES + 256 * 1024)], { type: "image/png" });
  const result = await compressImageUpload(largePng, "capture.png", "image/png");
  assert.equal(result.compressed, true);
  assert.equal(result.mimeType, "image/webp");
  assert.equal(result.name, "capture.webp");
  assert.equal(result.size, compressedBytes.length);
  assert.equal(drawnWidth, 2048);
  assert.equal(drawnHeight, 1152);
  assert.equal(closed, true);
});

test("compressImageUpload compresses >500k pixel images even under byte threshold", async (t) => {
  const oldFileReader = globalThis.FileReader;
  const oldDocument = globalThis.document;
  const oldCreateImageBitmap = globalThis.createImageBitmap;
  const compressedBytes = Buffer.alloc(48 * 1024, 3);
  const compressedDataUrl = `data:image/webp;base64,${compressedBytes.toString("base64")}`;

  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((buf) => {
        this.result = `data:image/png;base64,${Buffer.from(buf).toString("base64")}`;
        this.onload?.();
      });
    }
  }
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext() {
      return { drawImage() {} };
    },
    toDataURL(mime: string) {
      if (mime === "image/webp") return compressedDataUrl;
      return "data:image/png;base64,AA==";
    },
  };
  Object.assign(globalThis, {
    FileReader: FakeFileReader,
    document: { createElement: () => fakeCanvas },
    createImageBitmap: async () => ({ width: 1000, height: Math.ceil(IMAGE_COMPRESS_PIXEL_THRESHOLD / 1000) + 100, close: () => {} }),
  });
  t.after(() => Object.assign(globalThis, {
    FileReader: oldFileReader,
    document: oldDocument,
    createImageBitmap: oldCreateImageBitmap,
  }));

  const mediumPng = new Blob([new Uint8Array(Math.min(160 * 1024, IMAGE_COMPRESS_THRESHOLD_BYTES - 1024))], { type: "image/png" });
  const result = await compressImageUpload(mediumPng, "screenshot.png", "image/png");
  assert.equal(result.compressed, true);
  assert.equal(result.mimeType, "image/webp");
  assert.equal(result.name, "screenshot.webp");
  assert.equal(result.size, compressedBytes.length);
});

test("compressImageUpload steps down quality and dimensions to reach target byte budget", async (t) => {
  const oldFileReader = globalThis.FileReader;
  const oldDocument = globalThis.document;
  const oldCreateImageBitmap = globalThis.createImageBitmap;
  const attempts: Array<{ width: number; quality: number }> = [];

  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((buf) => {
        this.result = `data:image/png;base64,${Buffer.from(buf).toString("base64")}`;
        this.onload?.();
      });
    }
  }
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext() {
      return { drawImage() {} };
    },
    toDataURL(mime: string, quality?: number) {
      if (mime !== "image/webp") return "data:image/png;base64,AA==";
      const q = quality ?? 0.85;
      attempts.push({ width: this.width, quality: q });
      const size = this.width <= 1600 && q <= 0.72
        ? Math.floor(IMAGE_COMPRESS_TARGET_BYTES * 0.7)
        : Math.floor(IMAGE_COMPRESS_TARGET_BYTES * 1.6);
      return `data:image/webp;base64,${Buffer.alloc(size, 5).toString("base64")}`;
    },
  };
  Object.assign(globalThis, {
    FileReader: FakeFileReader,
    document: { createElement: () => fakeCanvas },
    createImageBitmap: async () => ({ width: 3200, height: 1800, close: () => {} }),
  });
  t.after(() => Object.assign(globalThis, {
    FileReader: oldFileReader,
    document: oldDocument,
    createImageBitmap: oldCreateImageBitmap,
  }));

  const bigPng = new Blob([new Uint8Array(2 * 1024 * 1024)], { type: "image/png" });
  const result = await compressImageUpload(bigPng, "hi-res.png", "image/png");
  assert.equal(result.compressed, true);
  assert.ok(result.size <= IMAGE_COMPRESS_TARGET_BYTES);
  assert.ok(attempts.some((entry) => entry.width === 1600 && entry.quality === 0.72));
});
