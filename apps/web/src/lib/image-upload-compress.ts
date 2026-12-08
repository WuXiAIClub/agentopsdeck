export type CompressImageOptions = {
  sizeThresholdBytes?: number;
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

export const IMAGE_COMPRESS_THRESHOLD_BYTES = 512 * 1024;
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
  if (file.size <= thresholdBytes) {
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
    const { width, height, scaled } = computeScaledDimensions(decoded.width, decoded.height, maxDimension);
    if (width <= 0 || height <= 0) {
      return fallback();
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return fallback();
    }
    decoded.draw(ctx, width, height);

    // Prefer WebP (preserves alpha & compresses PNG screenshots heavily), then JPEG.
    const candidates = mimeType === "image/jpeg"
      ? ["image/jpeg", "image/webp"]
      : ["image/webp", "image/jpeg"];
    const encoded = encodeCanvasDataUrl(canvas, candidates, quality);
    if (!encoded) {
      return fallback();
    }
    const compressedSize = estimateDataUrlByteLength(encoded.dataUrl);
    if (compressedSize <= 0 || (!scaled && compressedSize >= file.size * minSavingsRatio) || compressedSize >= file.size) {
      return fallback();
    }
    return {
      mimeType: encoded.mimeType,
      size: compressedSize,
      dataUrl: encoded.dataUrl,
      compressed: true,
      name: replaceFileExtension(name, encoded.mimeType),
    };
  } catch {
    return fallback();
  } finally {
    decoded.close();
  }
}
