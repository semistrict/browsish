import type { IconDotSpec } from "@loopin/browser-agent";

export const DEFAULT_ICON_PATHS = {
  16: "icons/icon-16.png",
  32: "icons/icon-32.png",
  48: "icons/icon-48.png",
  128: "icons/icon-128.png",
} as const;

const SIZES = [16, 32] as const;

const baseBitmapCache = new Map<number, Promise<ImageBitmap | null>>();
const renderedIconCache = new Map<string, Record<number, ImageData>>();

async function loadBaseBitmap(size: number): Promise<ImageBitmap | null> {
  if (typeof fetch !== "function" || typeof createImageBitmap !== "function") {
    return null;
  }
  const cached = baseBitmapCache.get(size);
  if (cached) return cached;

  const path = size <= 16 ? DEFAULT_ICON_PATHS[16] : DEFAULT_ICON_PATHS[32];
  const promise = (async () => {
    try {
      const url = chrome.runtime.getURL(path);
      const res = await fetch(url);
      if (!res.ok) return null;
      const blob = await res.blob();
      return await createImageBitmap(blob);
    } catch {
      return null;
    }
  })();
  baseBitmapCache.set(size, promise);
  return promise;
}

async function renderDottedIcon(
  dot: IconDotSpec,
  pulsePhase: number,
): Promise<Record<number, ImageData> | null> {
  if (typeof OffscreenCanvas === "undefined") return null;

  const phaseKey = dot.pulse ? String(pulsePhase % 2) : "static";
  const cacheKey = `${dot.color}:${dot.ringColor ?? ""}:${phaseKey}`;
  const cached = renderedIconCache.get(cacheKey);
  if (cached) return cached;

  const imageData: Record<number, ImageData> = {};
  for (const size of SIZES) {
    const bitmap = await loadBaseBitmap(size);
    if (!bitmap) return null;

    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(bitmap, 0, 0, size, size);

    const scale = size / 16;
    const cx = 12.2 * scale;
    const cy = 3.8 * scale;
    const expanded = dot.pulse && pulsePhase % 2 === 1;
    const dotRadius = (expanded ? 2.9 : 2.5) * scale;

    if (dot.pulse && dot.ringColor) {
      ctx.beginPath();
      ctx.arc(cx, cy, (expanded ? 4.3 : 3.4) * scale, 0, Math.PI * 2);
      ctx.fillStyle = dot.ringColor;
      ctx.globalAlpha = expanded ? 0.8 : 0.45;
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    ctx.beginPath();
    ctx.arc(cx, cy, dotRadius + 1.0 * scale, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();

    ctx.beginPath();
    ctx.arc(cx, cy, dotRadius, 0, Math.PI * 2);
    ctx.fillStyle = dot.color;
    ctx.fill();

    imageData[size] = ctx.getImageData(0, 0, size, size);
  }

  renderedIconCache.set(cacheKey, imageData);
  return imageData;
}

export async function applyToolbarIcon(
  tabId: number | undefined,
  dot: IconDotSpec | null,
  pulsePhase: number,
): Promise<void> {
  if (!dot) {
    await chrome.action.setIcon(
      tabId !== undefined ? { tabId, path: DEFAULT_ICON_PATHS } : { path: DEFAULT_ICON_PATHS },
    );
    return;
  }

  const imageData = await renderDottedIcon(dot, pulsePhase);
  if (!imageData) {
    await chrome.action.setIcon(
      tabId !== undefined ? { tabId, path: DEFAULT_ICON_PATHS } : { path: DEFAULT_ICON_PATHS },
    );
    return;
  }

  await chrome.action.setIcon(tabId !== undefined ? { tabId, imageData } : { imageData });
}
