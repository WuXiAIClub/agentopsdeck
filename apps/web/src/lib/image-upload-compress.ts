export type CompressImageOptions = {
  sizeThresholdBytes?: number;
  pixelThreshold?: number;
  targetBytes?: number;
  maxDimension?: number;
  quality?: number;
  minSavingsRatio?: number;
};

export type CompressedImageResult = {
  mimeType: string;
  size: number;
  dataUrl: string;
  compressed: boolean;
  name: string;
};

export const IMAGE_COMPRESS_THRESHOLD_BYTES = 200 * 1024;
export const IMAGE_COMPRESS_PIXEL_THRESHOLD = 500_000;
export const IMAGE_COMPRESS_TARGET_BYTES = 400 * 1024;
export const IMAGE_COMPRESS_MIN_INSPECT_BYTES = 32 * 1024;
export const IMAGE_COMPRESS_MAX_DIMENSION = 2048;
export const IMAGE_COMPRESS_QUALITY = 0.85;
export const IMAGE_COMPRESS_MIN_SAVINGS_RATIO = 0.92;

const COMPRESSIBLE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

export function isCompressibleImageMime(mimeType: string): boolean {
  return COMPRESSIBLE_IMAGE_MIME_TYPES.has(mimeType.toLowerCase());
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxDimension = IMAGE_COMPRESS_MAX_DIMENSION,
): { width: number; height: number; scaled: boolean } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 0, height: 0, scaled: false };
  }
  const longest = Math.max(width, height);
  if (longest <= maxDimension) {
    return { width: Math.round(width), height: Math.round(height), scaled: false };
  }
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scaled: true,
  };
}

export function estimateDataUrlByteLength(dataUrl: string): number {
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex < 0) return dataUrl.length;
  const base64 = dataUrl.slice(commaIndex + 1);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

export function replaceFileExtension(name: string, mimeType: string): string {
  const ext = mimeType === "image/webp" ? "webp" : mimeType === "image/jpeg" ? "jpg" : mimeType === "image/png" ? "png" : "";
  if (!ext) return name;
  const trimmed = name.trim();
  if (!trimmed) return `image.${ext}`;
  const dotIndex = trimmed.lastIndexOf(".");
  if (dotIndex <= 0) return `${trimmed}.${ext}`;
  return `${trimmed.slice(0, dotIndex)}.${ext}`;
}

export function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read attachment."));
    };
    reader.onerror = () => reject(new Error("Could not read attachment."));
    reader.readAsDataURL(file);
  });
}

type DecodedImage = {
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void;
  close: () => void;
};

async function decodeImageForCanvas(file: Blob): Promise<DecodedImage | undefined> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        width: bitmap.width,
        height: bitmap.height,
        draw: (ctx, width, height) => ctx.drawImage(bitmap, 0, 0, width, height),
        close: () => {
          try { bitmap.close(); } catch { /* ignore */ }
        },
      };
    } catch {
      // Fall back to HTMLImageElement decoding below.
    }
  }
  if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return undefined;
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("Failed to decode image."));
      element.src = objectUrl;
    });
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      draw: (ctx, width, height) => ctx.drawImage(img, 0, 0, width, height),
      close: () => {
        try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
      },
    };
  } catch {
    try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
    return undefined;
  }
}

function encodeCanvasDataUrl(canvas: HTMLCanvasElement, preferredMimeTypes: string[], quality: number): { mimeType: string; dataUrl: string } | undefined {
  for (const targetMime of preferredMimeTypes) {
    try {
      const dataUrl = canvas.toDataURL(targetMime, quality);
      if (dataUrl.startsWith(`data:${targetMime};base64,`)) {
        return { mimeType: targetMime, dataUrl };
      }
    } catch {
      // Try next candidate MIME type.
    }
  }
  return undefined;
}

export async function compressImageUpload(
  file: Blob,
  name: string,
  mimeType: string,
  options: CompressImageOptions = {},
): Promise<CompressedImageResult> {
  const thresholdBytes = options.sizeThresholdBytes ?? IMAGE_COMPRESS_THRESHOLD_BYTES;
  const pixelThreshold = options.pixelThreshold ?? IMAGE_COMPRESS_PIXEL_THRESHOLD;
  const targetBytes = options.targetBytes ?? IMAGE_COMPRESS_TARGET_BYTES;
  const maxDimension = options.maxDimension ?? IMAGE_COMPRESS_MAX_DIMENSION;
  const quality = options.quality ?? IMAGE_COMPRESS_QUALITY;
  const minSavingsRatio = options.minSavingsRatio ?? IMAGE_COMPRESS_MIN_SAVINGS_RATIO;

  const fallback = async (): Promise<CompressedImageResult> => {
    const dataUrl = await fileToDataUrl(file);
    return {
      mimeType,
      size: file.size || estimateDataUrlByteLength(dataUrl),
      dataUrl,
      compressed: false,
      name,
    };
  };

  if (!isCompressibleImageMime(mimeType)) {
    return fallback();
  }
  const minInspectBytes = Math.min(thresholdBytes, IMAGE_COMPRESS_MIN_INSPECT_BYTES);
  if (file.size <= minInspectBytes) {
    return fallback();
  }
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    return fallback();
  }

  const decoded = await decodeImageForCanvas(file);
  if (!decoded) {
    return fallback();
  }

  try {
    const pixelCount = decoded.width * decoded.height;
    const exceedsBytes = file.size > thresholdBytes;
    const exceedsPixels = pixelCount > pixelThreshold;
    const exceedsDimension = Math.max(decoded.width, decoded.height) > maxDimension;
    if (!exceedsBytes && !exceedsPixels && !exceedsDimension) {
      return fallback();
    }

    const candidates = mimeType === "image/jpeg"
      ? ["image/jpeg", "image/webp"]
      : ["image/webp", "image/jpeg"];
    const dimensionSteps = [maxDimension, 1600, 1280].filter((dim, idx, arr) =>
      dim > 0 && dim <= maxDimension && arr.indexOf(dim) === idx,
    );
    const qualitySteps = [quality, 0.72, 0.6].filter((q, idx, arr) =>
      q > 0 && q <= quality && arr.indexOf(q) === idx,
    );

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return fallback();
    }

    let best: { mimeType: string; dataUrl: string; size: number; scaled: boolean } | undefined;
    for (const stepMaxDimension of dimensionSteps) {
      const { width, height, scaled } = computeScaledDimensions(decoded.width, decoded.height, stepMaxDimension);
      if (width <= 0 || height <= 0) {
        continue;
      }
      canvas.width = width;
      canvas.height = height;
      decoded.draw(ctx, width, height);

      for (const stepQuality of qualitySteps) {
        const encoded = encodeCanvasDataUrl(canvas, candidates, stepQuality);
        if (!encoded) continue;
        const compressedSize = estimateDataUrlByteLength(encoded.dataUrl);
        if (compressedSize <= 0) continue;
        if (!best || compressedSize < best.size) {
          best = { mimeType: encoded.mimeType, dataUrl: encoded.dataUrl, size: compressedSize, scaled };
        }
        if (compressedSize <= targetBytes && compressedSize < file.size) {
          break;
        }
      }
      if (best && best.size <= targetBytes && best.size < file.size) {
        break;
      }
    }

    if (!best) {
      return fallback();
    }
    if ((!best.scaled && best.size >= file.size * minSavingsRatio) || best.size >= file.size) {
      return fallback();
    }
    return {
      mimeType: best.mimeType,
      size: best.size,
      dataUrl: best.dataUrl,
      compressed: true,
      name: replaceFileExtension(name, best.mimeType),
    };
  } catch {
    return fallback();
  } finally {
    decoded.close();
  }
}

/** Process image uploads sequentially (1 at a time) to bound mobile canvas/decode peak memory (IMG-02). */
export async function compressImagesSequentially<T, R>(
  files: readonly T[],
  compressOne: (file: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (const file of files) {
    results.push(await compressOne(file));
  }
  return results;
}
