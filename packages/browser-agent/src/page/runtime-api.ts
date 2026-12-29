/**
 * Contract between the agent core and the in-page runtime (`page-runtime.js`), which installs
 * itself as `window.__loopin` in a tab's page world.
 */
import type { CommandError, FormField, TabCommandResult } from "@loopin/protocol";
import type { EvaluationOutput, EvaluationSnapshot, ElementAction } from "./evaluation-snapshot";
import type { ActivityKind } from "../state/activity";

/** Bump whenever {@link LoopinPageRuntime} changes, so stale runtimes in open tabs get replaced. */
export const PAGE_RUNTIME_VERSION = 15;

/**
 * DOM event the runtime dispatches on `window` when the user presses Stop in the page overlay.
 * The host observes it from a world the page cannot reach and raises `AgentChannel.onStopRequested`.
 */
export const STOP_EVENT_NAME = "__loopin_user_stop__";

export type RuntimeActionResult<T = { ok: true }> = T | { ok: false; error: CommandError };

/** A rectangle in CSS pixels, relative to the top-left corner of what a viewport capture shows. */
export interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where an element sits in a viewport capture taken right after `prepareElementCapture`. */
export interface ElementCapture {
  /** The visible part of the element: on screen, and not clipped by a scrolling ancestor. */
  clip: ViewportRect;
  /** What a capture spans, in CSS px, at whatever pixel density (less than the window when pinch-zoomed). */
  viewport: { width: number; height: number };
  /** Whether part of the element is hidden (off screen or clipped), and so outside `clip`. */
  truncated: boolean;
}

/** Metadata about one direct `<iframe>` element present in a frame's accessibility snapshot. */
export interface ChildIframeInfo {
  /** Exact ref of the `<iframe>` element in this frame's snapshot (e.g. "e286" or "f1e3"). */
  ref: string;
  /** Index of `iframe.contentWindow` inside this frame's `window[0..length-1]`, or -1 if unmatched. */
  childIndex: number;
  /** Resolved `src` URL (or raw attribute if relative/empty). */
  src: string;
  /** `http(s)` origin of `src` when parseable, e.g. `"https://support.cloud.google.com"`. */
  origin?: string;
  /** Whether `iframe.contentDocument` was readable from this frame. */
  sameOrigin: boolean;
}

/** Per-frame accessibility snapshot returned by `snapshotFrame` before cross-frame stitching. */
export interface FrameSnapshotData {
  url: string;
  title: string;
  yaml: string;
  /** Index path from `window.top`: `[]` for top frame, `[0]` for first child, `[0, 1]` for nested. */
  framePath: number[];
  iframes: ChildIframeInfo[];
  /** Label of the topmost visible modal dialog when this frame auto-scoped to a modal. */
  scopedModal?: string;
}

/** Optional scoping/compaction parameters passed to `snapshot` / `snapshotFrame`. */
export interface PageSnapshotOptions {
  selector?: string | null;
  full?: boolean;
  compact?: boolean;
  depth?: number | null;
}

/** Geometry of an `<iframe>`'s visible content area in its owning frame's visual viewport. */
export interface IframeViewportBox {
  /** Top-left corner of the iframe's content area (inside border/padding) in this frame's visual viewport. */
  contentOrigin: { x: number; y: number };
  /** Visible clipped region of the iframe's content area in this frame's visual viewport. */
  visible: ViewportRect;
  /** Visual viewport dimensions of this frame, in CSS px. */
  viewport: { width: number; height: number };
}

export interface LoopinPageRuntime {
  version: number;
  snapshot(
    onlyInteractive: boolean,
    includePatterns: string[] | null,
    showIndicator?: boolean,
    options?: PageSnapshotOptions | null,
  ): RuntimeActionResult<{ ok: true; result: TabCommandResult }>;
  /** Captures this frame's unfiltered ARIA snapshot (prefixing refs with `f{frameSeq}` when `frameSeq > 0`). */
  snapshotFrame(
    frameSeq: number,
    showIndicator?: boolean,
    options?: PageSnapshotOptions | null,
  ): RuntimeActionResult<{ ok: true; frame: FrameSnapshotData }>;
  click(ref: string | null, doubleClick: boolean, label?: string, selector?: string | null): Promise<RuntimeActionResult>;
  hover(ref: string, label?: string): Promise<RuntimeActionResult>;
  drag(startRef: string, endRef: string, label?: string): Promise<RuntimeActionResult>;
  selectOption(ref: string, values: string[], label?: string): Promise<RuntimeActionResult>;
  type(
    ref: string,
    text: string,
    submit: boolean,
    slowly: boolean,
    label?: string,
  ): Promise<RuntimeActionResult>;
  fillForm(fields: readonly FormField[], label?: string): Promise<RuntimeActionResult>;
  pressKey(key: string): Promise<RuntimeActionResult>;
  waitFor(timeSec: number | null, text: string | null, textGone: string | null): Promise<RuntimeActionResult>;
  /** Whether this frame's rendered body text contains `needle`. */
  hasText(needle: string): boolean;
  /** Whether this frame currently holds keyboard focus on a non-iframe element. */
  hasFocus(): boolean;
  historyNav(direction: "back" | "forward"): RuntimeActionResult;
  captureEvaluation(ref: string | null, label: string, described?: boolean): Promise<RuntimeActionResult<{
    ok: true; documentId: string; snapshot: EvaluationSnapshot;
  }>>;
  queryElements(documentId: string, selector: string, all: boolean): RuntimeActionResult<{ ok: true; ids: number[] }>;
  actOnElement(documentId: string, id: number, action: ElementAction): RuntimeActionResult<{ ok: true; value: string | null }>;
  highlight(documentId: string, changes: EvaluationOutput["highlights"]): RuntimeActionResult;
  evaluate(
    fnSource: string,
    ref: string | null,
    label?: string,
    described?: boolean,
  ): Promise<RuntimeActionResult<{ ok: true; valueJson: string }>>;
  /**
   * Scrolls the element into view, waits for the page to settle, and reports where a viewport
   * capture taken right afterwards will show it.
   */
  prepareElementCapture(ref: string): Promise<RuntimeActionResult<{ ok: true; capture: ElementCapture }>>;
  /** Reports an `<iframe>` element's content-box geometry for translating nested element captures. */
  getIframeViewportBox(ref: string): RuntimeActionResult<{ ok: true; box: IframeViewportBox }>;
  indicate(kind: ActivityKind, label: string, described?: boolean): RuntimeActionResult;
  /** The agent says it has finished: shows its summary with a green check until the next command. */
  done(label: string): RuntimeActionResult;
  syncRecent(kind: ActivityKind, at: number, label?: string, described?: boolean): RuntimeActionResult;
  setOverlayHidden(hidden: boolean): RuntimeActionResult;
  /** Whether this frame's own site, which may differ from the tab's, is one of `hosts`. */
  isOnSite(hosts: readonly string[]): boolean;
  /** Fails what is under way in this frame with `reason`, before it does anything more. */
  stopActions(reason: CommandError): RuntimeActionResult;
  /** Removes the overlay as sharing ends. The top frame says `farewell` to the user for a moment. */
  destroyOverlay(farewell?: string): RuntimeActionResult;
}

export type PageRuntimeMethod = Exclude<keyof LoopinPageRuntime, "version">;

declare global {
  interface Window {
    __loopin?: LoopinPageRuntime;
  }
}
