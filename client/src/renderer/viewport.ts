// Aspect-preserving scene-to-viewport fit math shared by CanvasKit compositing
// and pointer/tap coordinate mapping. Never stretches X and Y non-uniformly.

import type { Point2D, ViewZoomState } from "./touch";

export interface SceneFit {
  /** Uniform CSS-pixel scale from remote scene coordinates into local CSS viewport. */
  scale: number;
  /** Horizontal letterbox offset in local CSS pixels. */
  offsetX: number;
  /** Vertical letterbox offset in local CSS pixels. */
  offsetY: number;
  /** True when the remote scene does not fill the entire local CSS viewport. */
  letterboxed: boolean;
}

const IDENTITY_FIT: SceneFit = {
  scale: 1,
  offsetX: 0,
  offsetY: 0,
  letterboxed: false,
};

export function computeSceneFit(
  cssWidth: number,
  cssHeight: number,
  sceneWidth: number,
  sceneHeight: number,
): SceneFit {
  if (
    !Number.isFinite(cssWidth) ||
    !Number.isFinite(cssHeight) ||
    !Number.isFinite(sceneWidth) ||
    !Number.isFinite(sceneHeight) ||
    cssWidth <= 0 ||
    cssHeight <= 0 ||
    sceneWidth <= 0 ||
    sceneHeight <= 0
  ) {
    return IDENTITY_FIT;
  }

  const sx = cssWidth / sceneWidth;
  const sy = cssHeight / sceneHeight;
  const scale = Math.min(sx, sy);

  // Within sub-pixel rounding of an exact match: fill cleanly without clipping/letterboxing.
  if (
    Math.abs(sceneWidth * scale - cssWidth) <= 1 &&
    Math.abs(sceneHeight * scale - cssHeight) <= 1 &&
    Math.abs(scale - 1) <= 0.005
  ) {
    return IDENTITY_FIT;
  }

  const drawnW = sceneWidth * scale;
  const drawnH = sceneHeight * scale;
  const offsetX = Math.max(0, (cssWidth - drawnW) * 0.5);
  const offsetY = Math.max(0, (cssHeight - drawnH) * 0.5);
  const letterboxed = offsetX > 0.5 || offsetY > 0.5;
  return { scale, offsetX, offsetY, letterboxed };
}

/**
 * Multiplayer scene projection: fits the shared envelope width into the local viewport
 * without ever squishing vertically when virtual Chrome grows tall for independent scrolling,
 * and translates vertically by this viewer's independent `scrollY` offset in scene CSS px.
 */
export function computeMultiplayerSceneFit(
  cssWidth: number,
  cssHeight: number,
  sceneWidth: number,
  sceneHeight: number,
  scrollY: number,
): SceneFit {
  if (
    !Number.isFinite(cssWidth) ||
    !Number.isFinite(cssHeight) ||
    !Number.isFinite(sceneWidth) ||
    !Number.isFinite(sceneHeight) ||
    cssWidth <= 0 ||
    cssHeight <= 0 ||
    sceneWidth <= 0 ||
    sceneHeight <= 0
  ) {
    return IDENTITY_FIT;
  }

  const rawScale = sceneWidth > cssWidth ? cssWidth / sceneWidth : 1;
  const scale = Math.abs(rawScale - 1) <= 0.005 ? 1 : rawScale;
  const drawnW = sceneWidth * scale;
  const offsetX = Math.max(0, (cssWidth - drawnW) * 0.5);
  const clampedScrollY = Number.isFinite(scrollY) ? Math.max(0, scrollY) : 0;
  const offsetY = -clampedScrollY * scale;
  const visibleBottomCss = (sceneHeight - clampedScrollY) * scale;
  const letterboxed = offsetX > 0.5 || visibleBottomCss < cssHeight - 0.5;
  return { scale, offsetX, offsetY, letterboxed };
}

export function viewPointToScene(
  zoom: ViewZoomState,
  fit: SceneFit,
  viewX: number,
  viewY: number,
): Point2D {
  const z = zoom.scale > 0 ? zoom.scale : 1;
  const fs = fit.scale > 0 ? fit.scale : 1;
  const unzoomedX = (viewX - zoom.panX) / z;
  const unzoomedY = (viewY - zoom.panY) / z;
  return {
    x: (unzoomedX - fit.offsetX) / fs,
    y: (unzoomedY - fit.offsetY) / fs,
  };
}

export function scenePointToView(
  zoom: ViewZoomState,
  fit: SceneFit,
  sceneX: number,
  sceneY: number,
): Point2D {
  return {
    x: (sceneX * fit.scale + fit.offsetX) * zoom.scale + zoom.panX,
    y: (sceneY * fit.scale + fit.offsetY) * zoom.scale + zoom.panY,
  };
}
