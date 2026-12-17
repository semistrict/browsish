/**
 * Image work on viewport captures, done in the agent core so every host shares it. It needs only
 * `createImageBitmap` and `OffscreenCanvas`, which both a service worker (the Chrome extension)
 * and a page (the Mac app's agent page) have.
 */
import type { ElementCapture } from "../page/runtime-api";
import type { ScreenshotFormat } from "../platform";

export interface ImageEncoding {
  format: ScreenshotFormat;
  /** JPEG quality from 0 to 100; ignored for PNG. */
  quality?: number;
}

export const IMAGE_MIME_TYPES = {
  png: "image/png",
  jpeg: "image/jpeg",
} as const satisfies Record<ScreenshotFormat, string>;

/** Crops a PNG viewport capture (base64) to an element and encodes the result (base64). */
export type CropToElement = (png: string, element: ElementCapture, output: ImageEncoding) => Promise<string>;

export const cropToElement: CropToElement = async (png, element, output) => {
  const bitmap = await createImageBitmap(new Blob([decodeBase64(png)], { type: IMAGE_MIME_TYPES.png }));
  try {
    // The capture spans the viewport at the display's pixel density (and the page's zoom).
    const scaleX = bitmap.width / element.viewport.width;
    const scaleY = bitmap.height / element.viewport.height;
    const { clip } = element;
    const left = clamp(Math.round(clip.x * scaleX), 0, bitmap.width - 1);
    const top = clamp(Math.round(clip.y * scaleY), 0, bitmap.height - 1);
    const width = clamp(Math.round((clip.x + clip.width) * scaleX), left + 1, bitmap.width) - left;
    const height = clamp(Math.round((clip.y + clip.height) * scaleY), top + 1, bitmap.height) - top;

    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not crop the screenshot: no 2D canvas context");
    context.drawImage(bitmap, left, top, width, height, 0, 0, width, height);
    const blob = await canvas.convertToBlob(
      output.format === "jpeg"
        ? { type: IMAGE_MIME_TYPES.jpeg, quality: (output.quality ?? 92) / 100 }
        : { type: IMAGE_MIME_TYPES.png },
    );
    return encodeBase64(new Uint8Array(await blob.arrayBuffer()));
  } finally {
    bitmap.close();
  }
};

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  // Chunked: spreading a whole screenshot into one String.fromCharCode call overflows the stack.
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return btoa(chunks.join(""));
}
