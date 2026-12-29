import {
  pageTextWait,
  TEXT_WAIT_DEFAULT_SEC,
  type BatchStep,
  type CommandError,
  type PageCommand,
  type TabCommandResult,
  type TextWait,
} from "@loopin/protocol";
import type { ElementCapture, PageSnapshotOptions } from "../page/runtime-api";
import type { BrowserPlatform, ScreenshotFormat } from "../platform";
import { createSerialQueue, type SerialQueue } from "../serial-queue";
import { classifyCommand, type ActivityKind } from "../state/activity";
import {
  parseFrameRef,
  stitchFrameSnapshots,
  type CapturedFrameSnapshot,
  type FrameAncestorLink,
} from "./frame-snapshot";
import {
  compactSnapshotYaml,
  DEFAULT_SNAPSHOT_MAX_CHARS,
  diffSnapshotYaml,
  FILTERED_SNAPSHOT_MAX_CHARS,
} from "./snapshot-diff";
import { evaluateInSandbox } from "./sandbox-evaluation";
import type { PageRuntimeClient } from "./page-runtime-client";
import { readTabGrants } from "./tab-grants";
import {
  captureWhenSettled,
  SETTLE_COMMAND_DEADLINE_MS,
  type CapturedPage,
  type PageCapture,
} from "./page-settling";
import { captureWhenMatched, waitForText, type HasText } from "./text-wait";
import type { TabLoadWatcher } from "./tab-loads";
import { cropToElement, IMAGE_MIME_TYPES, type CropToElement, type ImageEncoding } from "./viewport-image";

type ScreenshotCommand = Extract<PageCommand, { type: "browser_take_screenshot" }>;

export type TabActionOutcome =
  | { ok: true; result: TabCommandResult }
  | { ok: false; error: CommandError };

/** The part of the platform that executing tab commands needs. */
export type TabActionPlatform = Pick<
  BrowserPlatform,
  "tabAccess" | "tabs" | "evaluateSnapshot" | "captureStage" | "captureScreenshot" | "classifyError" | "isTransientNavigationError"
>;

export interface TabCommandExecutorOptions {
  crop?: CropToElement;
  /** Called after each multi-frame snapshot with the tab's inaccessible cross-origin iframe origins. */
  onBlockedIframes?: (tabId: number, origins: string[]) => void;
}

export interface TabCommandExecutor {
  execute(tabId: number, command: PageCommand, options?: ExecuteOptions): Promise<TabActionOutcome>;
  /** Clears cached frame mappings for a tab that closed or detached. */
  forgetTab?(tabId: number): void;
  /**
   * Forgets what every tab showed, which later snapshots are compared with. A page may have embedded
   * a site that loopin may no longer read, and a comparison would still quote it.
   */
  forgetSnapshots?(): void;
}

export interface ExecuteOptions {
  /**
   * Aborts, with a `CommandError` as the reason, when the tab stops being shared. The command then
   * fails with it at once, and does nothing more to the page or the browser.
   */
  share?: AbortSignal;
  /** Why the command may not go on although the tab is still shared, e.g. on another origin. */
  validateShare?: () => CommandError | undefined;
}

interface TabFrameTable {
  nextSeq: number;
  frameIdToSeq: Map<number, number>;
  seqToFrameId: Map<number, number>;
  ancestorsByFrameId: Map<number, FrameAncestorLink[]>;
  lastActiveFrameId: number;
}

const backgroundCaptureRefused: TabActionOutcome = {
  ok: false,
  error: {
    code: "EXECUTION_FAILED",
    message:
      "This tab is in the background, and the browser can only capture the tab the user is looking at. " +
      "Read the page with browser_snapshot instead. If you need the image, retry with foreground: true " +
      "(CLI: --foreground), which briefly switches the user to this tab and back.",
  },
};

/** Which part of the page a snapshot reads, and whether the page shows that loopin is reading it. */
interface SnapshotView {
  onlyInteractive?: boolean;
  includePatterns?: string[] | null;
  compact?: boolean;
  selector?: string;
  depth?: number;
  full?: boolean;
  showIndicator?: boolean;
}

function snapshotBaselineKey(tabId: number, view?: SnapshotView): string {
  if (
    !view ||
    (!view.onlyInteractive &&
      !view.compact &&
      !view.selector &&
      view.depth === undefined &&
      !view.full &&
      !(view.includePatterns && view.includePatterns.length > 0))
  ) {
    return `${tabId}:default`;
  }
  return `${tabId}:${JSON.stringify([
    Boolean(view.onlyInteractive),
    Boolean(view.compact),
    view.selector ?? "",
    view.depth ?? null,
    Boolean(view.full),
    view.includePatterns ?? [],
  ])}`;
}

const STILL_CHANGING_NOTE =
  "The page was still changing when this snapshot was taken, so parts of it may be missing. If something you expect is not here, wait for its text with `loopin wait --text` (browser_wait_for).";

/** A command whose resulting page is to be reported. */
interface Arrival {
  kind: ActivityKind;
  label: string;
  startedAt: number;
  wait?: TextWait | null;
  navigated?: () => boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the executor remembers between commands. */
interface ExecutorState {
  frameTables: Map<number, TabFrameTable>;
  lastSnapshotByTab: Map<string, { url: string; fullYaml: string; scopedModal?: string }>;
  /**
   * One tab is on the capture stage at a time, so each capture hands the window back to the tab the
   * user was on and not to another agent's.
   */
  onCaptureStage: SerialQueue;
}

export function createTabCommandExecutor(
  platform: TabActionPlatform,
  runtime: PageRuntimeClient,
  cropOrOptions: CropToElement | TabCommandExecutorOptions = cropToElement,
): TabCommandExecutor {
  const options: TabCommandExecutorOptions =
    typeof cropOrOptions === "function" ? { crop: cropOrOptions } : cropOrOptions;
  const state: ExecutorState = {
    frameTables: new Map(),
    lastSnapshotByTab: new Map(),
    onCaptureStage: createSerialQueue(),
  };

  return {
    async execute(tabId, command, { share = new AbortController().signal, validateShare } = {}) {
      const run = createCommandRun(platform, runtime.during(share, Date.now() + SETTLE_COMMAND_DEADLINE_MS), share, state, options);
      return untilShareEnds(share, async () => {
        try {
          return await run(tabId, command, validateShare);
        } catch (err) {
          return { ok: false, error: platform.classifyError(err) };
        }
      });
    },
    forgetTab(tabId) {
      state.frameTables.delete(tabId);
      const prefix = `${tabId}:`;
      for (const key of [...state.lastSnapshotByTab.keys()]) {
        if (key.startsWith(prefix)) state.lastSnapshotByTab.delete(key);
      }
    },
    forgetSnapshots() {
      state.lastSnapshotByTab.clear();
    },
  };
}

/** Answers with the outcome of `work`, or with the reason as soon as `share` ends. */
function untilShareEnds(share: AbortSignal, work: () => Promise<TabActionOutcome>): Promise<TabActionOutcome> {
  const ended = (): TabActionOutcome => ({ ok: false, error: share.reason as CommandError });
  if (share.aborted) return Promise.resolve(ended());
  return new Promise((resolve, reject) => {
    const onEnd = () => resolve(ended());
    share.addEventListener("abort", onEnd, { once: true });
    void work().then(resolve, reject).finally(() => share.removeEventListener("abort", onEnd));
  });
}

/**
 * How to run a command under one share. `runtime` is bound to that share already; what acts on the
 * browser itself has to check `share` first.
 */
function createCommandRun(
  platform: TabActionPlatform,
  runtime: PageRuntimeClient,
  share: AbortSignal,
  { frameTables, lastSnapshotByTab, onCaptureStage }: ExecutorState,
  options: TabCommandExecutorOptions,
) {
  const crop = options.crop ?? cropToElement;

  // An interrupted command may still be running. It must leave nothing behind for the next share.
  const getFrameTable = (tabId: number): TabFrameTable => {
    share.throwIfAborted();
    let table = frameTables.get(tabId);
    if (!table) {
      table = {
        nextSeq: 1,
        frameIdToSeq: new Map([[0, 0]]),
        seqToFrameId: new Map([[0, 0]]),
        ancestorsByFrameId: new Map(),
        lastActiveFrameId: 0,
      };
      frameTables.set(tabId, table);
    }
    return table;
  };

  const assignFrameSeq = (table: TabFrameTable, frameId: number): number => {
    if (frameId === 0) return 0;
    const existing = table.frameIdToSeq.get(frameId);
    if (existing !== undefined) return existing;
    const seq = table.nextSeq;
    table.nextSeq += 1;
    table.frameIdToSeq.set(frameId, seq);
    table.seqToFrameId.set(seq, frameId);
    return seq;
  };

  const resolveFrameForRef = (
    tabId: number,
    ref: string,
  ): { ok: true; frameId: number } | { ok: false; error: CommandError } => {
    const { frameSeq } = parseFrameRef(ref);
    if (frameSeq === 0) return { ok: true, frameId: 0 };
    const table = frameTables.get(tabId);
    const frameId = table?.seqToFrameId.get(frameSeq);
    if (frameId === undefined) {
      return {
        ok: false,
        error: {
          code: "ELEMENT_NOT_FOUND",
          message: `Ref "${ref}" belongs to a frame that is no longer available. Capture a fresh browser_snapshot first.`,
        },
      };
    }
    return { ok: true, frameId };
  };

  const recordActiveFrame = (tabId: number, frameId: number): void => {
    getFrameTable(tabId).lastActiveFrameId = frameId;
  };

  const notifyTopFrameIfSubframe = async (
    tabId: number,
    frameId: number,
    kind: ActivityKind,
    label: string,
    described = false,
  ): Promise<void> => {
    if (frameId === 0) return;
    try {
      await runtime.call(tabId, "indicate", [kind, label, described]);
    } catch {
      // Best-effort top-frame bar update when acting inside an iframe
    }
  };

  const failure = (err: unknown): TabActionOutcome => ({ ok: false, error: platform.classifyError(err) });

  /**
   * On `activeTab` hosts a scripting refusal right after a navigation means the tab left the
   * origin the user granted. Hosts with permanent access never revoke, so the error stands.
   */
  const lostAccess = (outcome: TabActionOutcome): boolean =>
    platform.tabAccess === "activeTab" && !outcome.ok && outcome.error.code === "ACTIVE_TAB_REQUIRED";

  const crossOriginNavigated = (url?: string, prefix = "Navigated"): TabActionOutcome => ({
    ok: true,
    result: {
      type: "navigated",
      url,
      activeTabGrantRevoked: true,
      note: `${prefix} to a different origin, which revoked Chrome's activeTab grant. Ask the user to click the loopin icon once on the tab to resume, and run \`loopin wait --access\` (browser_wait_for with access=true).`,
    },
  });

  /** Reads the page as it is right now, in every frame loopin can reach. */
  const readPage = async (
    tabId: number,
    view: SnapshotView,
  ): Promise<PageCapture> => {
    const {
      onlyInteractive = false,
      includePatterns = null,
      compact = false,
      selector,
      depth,
      full = false,
      showIndicator = false,
    } = view;
    const pageOpts: PageSnapshotOptions | null =
      selector || full || compact || depth !== undefined
        ? {
            ...(selector ? { selector } : {}),
            ...(full ? { full: true } : {}),
            ...(compact ? { compact: true } : {}),
            ...(depth !== undefined ? { depth } : {}),
          }
        : null;
    const grantOf = await readTabGrants(platform);
    if (!runtime.supportsMultiFrame) {
      const single = pageOpts
        ? await runtime.call(tabId, "snapshot", [onlyInteractive, includePatterns, showIndicator, pageOpts])
        : await runtime.call(tabId, "snapshot", [onlyInteractive, includePatterns, showIndicator]);
      if (!single.ok) return single;
      if (single.result.type !== "snapshot") throw new Error("The page runtime returned no snapshot.");
      return { ok: true, page: { ...single.result, grant: grantOf(single.result.url) } };
    }

    const frameIds = await runtime.ensureAllFrames(tabId);
    const table = getFrameTable(tabId);

    // Prune frame IDs no longer present in the tab so stale refs fail cleanly.
    const liveIds = new Set(frameIds);
    for (const [id, seq] of [...table.frameIdToSeq.entries()]) {
      if (id !== 0 && !liveIds.has(id)) {
        table.frameIdToSeq.delete(id);
        table.seqToFrameId.delete(seq);
      }
    }

    const topRes = pageOpts
      ? await runtime.callInFrame(tabId, 0, "snapshotFrame", [0, showIndicator, pageOpts])
      : await runtime.callInFrame(tabId, 0, "snapshotFrame", [0, showIndicator]);
    if (!topRes.ok) return topRes;

    const captured: CapturedFrameSnapshot[] = [{ frameId: 0, frameSeq: 0, data: topRes.frame }];
    const subframes = frameIds.filter((id) => id !== 0);

    if (subframes.length > 0) {
      const subResults = await Promise.all(
        subframes.map(async (frameId): Promise<CapturedFrameSnapshot | null> => {
          const frameSeq = assignFrameSeq(table, frameId);
          try {
            const res = await runtime.callInFrame(tabId, frameId, "snapshotFrame", [frameSeq, false]);
            return res.ok ? { frameId, frameSeq, data: res.frame } : null;
          } catch {
            // Subframe may have navigated or detached mid-snapshot; ignore it.
            return null;
          }
        }),
      );
      for (const item of subResults) {
        if (item) captured.push(item);
      }
    }

    const grant = grantOf(topRes.frame.url);
    const stitched = stitchFrameSnapshots(captured, {
      onlyInteractive,
      includePatterns: includePatterns ?? undefined,
      compact,
      depth,
      grant,
    });
    table.ancestorsByFrameId = stitched.ancestorsByFrameId;
    options.onBlockedIframes?.(tabId, stitched.blockedOrigins);
    return { ok: true, page: { ...stitched, grant } };
  };

  const capturePage = async (tabId: number, view: SnapshotView = {}): Promise<PageCapture> => {
    try {
      return await readPage(tabId, view);
    } catch (err) {
      return {
        ok: false,
        error: platform.classifyError(err),
        documentReplaced: platform.isTransientNavigationError(err),
      };
    }
  };

  /** Turns a captured page into the command's result: what changed since the last one, or all of it. */
  const reportPage = (
    tabId: number,
    { url, title, yaml: rawYaml, grant, note, scopedModal }: CapturedPage & { scopedModal?: string },
    {
      mode = "full",
      filtered = false,
      view,
      textMatched,
    }: { mode?: "full" | "diff"; filtered?: boolean; view?: SnapshotView; textMatched?: boolean } = {},
  ): TabActionOutcome => {
    share.throwIfAborted();
    const key = snapshotBaselineKey(tabId, view);
    const previous = lastSnapshotByTab.get(key);
    lastSnapshotByTab.set(key, { url, fullYaml: rawYaml, scopedModal });
    // Opening or closing a modal dialog swaps the snapshot scope completely, so send the clean scoped tree.
    const scopeChanged = previous?.scopedModal !== scopedModal;
    const maxChars = filtered ? FILTERED_SNAPSHOT_MAX_CHARS : DEFAULT_SNAPSHOT_MAX_CHARS;
    const { yaml } =
      mode === "diff" && !scopeChanged && previous?.url === url
        ? diffSnapshotYaml(previous.fullYaml, rawYaml, undefined, maxChars)
        : compactSnapshotYaml(rawYaml, maxChars);
    return {
      ok: true,
      result: {
        type: "snapshot", url, title, yaml,
        ...(grant && { grant }),
        ...(textMatched !== undefined && { textMatched }),
        ...(note && { note }),
      },
    };
  };

  const takeSnapshot = async (tabId: number, mode: "full" | "diff"): Promise<TabActionOutcome> => {
    const capture = await capturePage(tabId);
    return capture.ok ? reportPage(tabId, capture.page, { mode }) : { ok: false, error: capture.error };
  };

  /** Tells whether any frame of a tab shows a text, or null while a new page replaces the one asked. */
  const hasTextIn = (tabId: number): HasText => async (needle) => {
    try {
      const frameIds = await runtime.ensureAllFrames(tabId);
      const checks = await Promise.all(
        frameIds.map(async (frameId) => {
          try {
            const shows = await runtime.callInFrame(tabId, frameId, "hasText", [needle]);
            // Anything else is a failure to ask, as when the page was replaced and has no runtime yet.
            return typeof shows === "boolean" ? shows : null;
          } catch (err) {
            // Subframes come and go. Without the top frame there is no page to ask.
            if (frameId === 0) throw err;
            return false;
          }
        }),
      );
      if (checks.includes(true)) return true;
      return checks[frameIds.indexOf(0)] === null ? null : false;
    } catch (err) {
      if (platform.isTransientNavigationError(err)) return null;
      throw err;
    }
  };

  const indicateTextWait = async (tabId: number, { text }: TextWait): Promise<void> => {
    const label = text
      ? `Waiting for "${text.slice(0, 18)}${text.length > 18 ? "…" : ""}"`
      : "Waiting for text to clear";
    try {
      await runtime.call(tabId, "indicate", ["query", label]);
    } catch {
      // Best-effort
    }
  };

  /**
   * Captures the page a command led to: as soon as it shows the text the command waits for, or
   * otherwise once it has stopped changing. `startedAt` is when the command began, since the wait
   * has to end before the command itself times out.
   */
  const captureArrival = async (
    tabId: number,
    startedAt: number,
    wait: TextWait | null | undefined,
  ): Promise<{ capture: PageCapture; notes: string[]; textMatched?: boolean }> => {
    const capture = () => capturePage(tabId);
    if (!wait) {
      const { capture: last, settled } = await captureWhenSettled(capture, startedAt);
      return { capture: last, notes: settled ? [] : [STILL_CHANGING_NOTE] };
    }

    const waitingSince = Date.now();
    const deadline = Math.min(
      waitingSince + (wait.time ?? TEXT_WAIT_DEFAULT_SEC) * 1_000,
      startedAt + SETTLE_COMMAND_DEADLINE_MS,
    );
    // Another page may start loading meanwhile, which must not hold up the answer. This run is only
    // for this command, and all that is left of it is to report the page.
    runtime = runtime.during(share, deadline);
    await indicateTextWait(tabId, wait);
    try {
      const { capture: last, unmet, settled } = await captureWhenMatched(
        wait,
        { capture, hasText: hasTextIn(tabId) },
        deadline,
      );
      if (unmet === null) return { capture: last, notes: settled ? [] : [STILL_CHANGING_NOTE], textMatched: true };
      const waited = Math.max(0, Math.round((deadline - waitingSince) / 1_000));
      const note = `Waited ${waited}s without success for ${unmet}. This is the page as it is now.`;
      return { capture: last, notes: [note], textMatched: false };
    } catch (err) {
      return { capture: { ok: false, error: platform.classifyError(err) }, notes: [] };
    }
  };

  /**
   * Reports the page a command led to. `navigated` tells whether that is another page than before:
   * if not, the report shows only what changed.
   */
  const reportArrival = async (
    tabId: number,
    { kind, label, startedAt, wait, navigated = () => true }: Arrival,
    crossOrigin: { url?: string; prefix: string },
  ): Promise<TabActionOutcome> => {
    const { capture, notes, textMatched } = await captureArrival(tabId, startedAt, wait);
    if (!capture.ok) {
      const failed: TabActionOutcome = { ok: false, error: capture.error };
      return lostAccess(failed) ? crossOriginNavigated(crossOrigin.url, crossOrigin.prefix) : failed;
    }
    // Re-sync the top pill on the newly loaded document so recent activity stays visible.
    if (navigated()) await runtime.syncRecentActivity(tabId, kind, Date.now(), label);
    const { page } = capture;
    const note = [...notes, page.note].filter(Boolean).join("\n");
    return reportPage(tabId, { ...page, note }, { mode: navigated() ? "full" : "diff", textMatched });
  };

  /** Runs a page action that may navigate, then reports the resulting page. */
  const pageAction = async (
    tabId: number,
    kind: ActivityKind,
    label: string,
    act: () => Promise<TabActionOutcome | { ok: true }>,
    wait?: TextWait | null,
  ): Promise<TabActionOutcome> => {
    const startedAt = Date.now();
    const watcher = runtime.loads.watch(tabId);
    try {
      const res = await act();
      if (!res.ok) return res;

      await sleep(40);
      await watcher.waitIfLoading();
      if (!wait && !watcher.didNavigate()) {
        const capture = await capturePage(tabId);
        // The action may navigate only now, while its page is being read.
        const navigating = watcher.didNavigate() || (!capture.ok && capture.documentReplaced);
        if (!navigating) {
          if (capture.ok) return reportPage(tabId, capture.page, { mode: "diff" });
          const failed: TabActionOutcome = { ok: false, error: capture.error };
          return lostAccess(failed) ? crossOriginNavigated(undefined, "Action navigated") : failed;
        }
        await watcher.waitIfLoading();
      }
      return await reportArrival(
        tabId,
        // Without a text to wait for, this is only reached once the page was replaced.
        { kind, label, startedAt, wait, navigated: () => !wait || watcher.didNavigate() },
        { prefix: "Action navigated" },
      );
    } finally {
      watcher.dispose();
    }
  };

  /** Starts a navigation, waits for it, and reports the new page. */
  const navigation = async (
    tabId: number,
    kind: ActivityKind,
    label: string,
    start: () => Promise<TabActionOutcome | { ok: true }>,
    crossOrigin: { url?: string; prefix: string },
    wait?: TextWait | null,
  ): Promise<TabActionOutcome> => {
    const startedAt = Date.now();
    const watcher = runtime.loads.watch(tabId);
    try {
      const started = await start();
      if (!started.ok) return started;
      await watcher.waitForNavigation();
      return await reportArrival(tabId, { kind, label, startedAt, wait }, crossOrigin);
    } finally {
      watcher.dispose();
    }
  };

  /**
   * Runs `work`, which captures the tab. Where the host can only capture the tab a window shows and
   * that is another one, this switches to the tab and back if `foreground` allows it, and refuses
   * otherwise: agents must not move the user around unasked.
   */
  const whileShown = async (
    tabId: number,
    foreground: boolean,
    work: () => Promise<TabActionOutcome>,
  ): Promise<TabActionOutcome> => {
    const stage = platform.captureStage;
    if (!stage) return work();
    if (!foreground) return (await stage.isShown(tabId)) ? work() : backgroundCaptureRefused;
    return onCaptureStage(async () => {
      if (await stage.isShown(tabId)) return work();
      share.throwIfAborted();
      const switchBack = await stage.show(tabId, share);
      try {
        return await work();
      } finally {
        await switchBack();
      }
    });
  };

  /** Runs `work` with loopin's own overlay hidden, so captures never show it over the page. */
  const withoutOverlay = async <T>(tabId: number, work: () => Promise<T>): Promise<T> => {
    await runtime.setOverlayHidden(tabId, true);
    try {
      return await work();
    } finally {
      await runtime.setOverlayHidden(tabId, false);
    }
  };

  const capture = async (tabId: number, format: ScreenshotFormat, quality?: number): Promise<string> => {
    share.throwIfAborted();
    return platform.captureScreenshot(tabId, format, quality, share);
  };

  const captureViewport = (tabId: number, encoding: ImageEncoding): Promise<TabActionOutcome> =>
    withoutOverlay(tabId, async () => {
      await sleep(60);
      const base64 = await capture(tabId, encoding.format, encoding.quality);
      return { ok: true, result: { type: "screenshot", mimeType: IMAGE_MIME_TYPES[encoding.format], base64 } };
    });

  /** Translates a subframe element capture rect into top-frame visual viewport coordinates. */
  const translateSubframeCapture = async (
    tabId: number,
    frameId: number,
    ref: string,
    capture: ElementCapture,
  ): Promise<{ ok: true; capture: ElementCapture } | { ok: false; error: CommandError }> => {
    const ancestors = frameTables.get(tabId)?.ancestorsByFrameId.get(frameId) ?? [];
    if (ancestors.length === 0) return { ok: true, capture };

    let current: ElementCapture = capture;
    for (const { parentFrameId, iframeRef } of ancestors) {
      const boxRes = await runtime.callInFrame(tabId, parentFrameId, "getIframeViewportBox", [iframeRef]);
      if (!boxRes.ok) return boxRes;
      const { contentOrigin, visible, viewport } = boxRes.box;

      const shiftedLeft = current.clip.x + contentOrigin.x;
      const shiftedTop = current.clip.y + contentOrigin.y;
      const shiftedRight = shiftedLeft + current.clip.width;
      const shiftedBottom = shiftedTop + current.clip.height;

      const left = Math.max(shiftedLeft, visible.x);
      const top = Math.max(shiftedTop, visible.y);
      const right = Math.min(shiftedRight, visible.x + visible.width);
      const bottom = Math.min(shiftedBottom, visible.y + visible.height);

      if (right - left < 1 || bottom - top < 1) {
        return {
          ok: false,
          error: {
            code: "EXECUTION_FAILED",
            message: `Ref "${ref}" is outside the visible area of its enclosing iframe.`,
          },
        };
      }

      current = {
        clip: { x: left, y: top, width: right - left, height: bottom - top },
        viewport,
        truncated:
          current.truncated ||
          left > shiftedLeft ||
          top > shiftedTop ||
          right < shiftedRight ||
          bottom < shiftedBottom,
      };
    }

    return { ok: true, capture: current };
  };

  const captureElement = (tabId: number, ref: string, encoding: ImageEncoding): Promise<TabActionOutcome> =>
    withoutOverlay(tabId, async () => {
      const resolved = resolveFrameForRef(tabId, ref);
      if (!resolved.ok) return resolved;
      // The runtime measures once the page has settled (and repainted without the overlay):
      // capture right away, before anything moves.
      const prepared = await runtime.callInFrame(tabId, resolved.frameId, "prepareElementCapture", [ref]);
      if (!prepared.ok) return prepared;

      const translated =
        resolved.frameId === 0
          ? { ok: true as const, capture: prepared.capture }
          : await translateSubframeCapture(tabId, resolved.frameId, ref, prepared.capture);
      if (!translated.ok) return translated;

      const { capture: element } = translated;
      // Capture losslessly, so the crop is the only lossy encoding.
      const png = await capture(tabId, "png");
      const base64 = await crop(png, element, encoding);
      const note = element.truncated
        ? "Part of the element is off screen or scrolled out of its container: the screenshot shows only its visible part."
        : undefined;
      return {
        ok: true,
        result: { type: "screenshot", mimeType: IMAGE_MIME_TYPES[encoding.format], base64, ref, ...(note && { note }) },
      };
    });

  const screenshot = async (tabId: number, command: ScreenshotCommand, label: string): Promise<TabActionOutcome> => {
    const encoding: ImageEncoding = command.raw ? { format: "png" } : { format: "jpeg", quality: 50 };
    const { ref, foreground = false } = command;
    let outcome: TabActionOutcome;
    try {
      outcome = await whileShown(tabId, foreground, () =>
        ref === undefined ? captureViewport(tabId, encoding) : captureElement(tabId, ref, encoding),
      );
    } catch (err) {
      const classified = platform.classifyError(err);
      if (classified.code === "ACTIVE_TAB_REQUIRED") {
        return {
          ok: false,
          error: {
            code: "ACTIVE_TAB_REQUIRED",
            message:
              "Screenshots require clicking the loopin extension icon on this tab (Chrome activeTab permission). DOM commands (browser_snapshot, browser_click, browser_evaluate) still work without it.",
          },
        };
      }
      return { ok: false, error: classified };
    }
    if (!outcome.ok) return outcome;
    try {
      await runtime.call(tabId, "indicate", ["query", label]);
    } catch {
      // Best-effort visual feedback after capture
    }
    return outcome;
  };

  const waitForMultiFrame = async (
    tabId: number,
    { time, text, textGone }: TextWait,
  ): Promise<TabActionOutcome | { ok: true }> => {
    // Only sleep unconditionally when `time` is given without `text`/`textGone`.
    // When combined with `text`/`textGone`, `time` acts as the timeout in seconds.
    if (!text && !textGone) {
      if (time) {
        const waitRes = await runtime.call(tabId, "waitFor", [time, null, null]);
        if (!waitRes.ok) return waitRes;
      }
      return { ok: true };
    }

    await indicateTextWait(tabId, { text, textGone });
    const timeoutSec = time ? Math.min(30, time) : TEXT_WAIT_DEFAULT_SEC;
    const missed = await waitForText({ text, textGone }, hasTextIn(tabId), Date.now() + timeoutSec * 1_000);
    if (missed === null) return { ok: true };

    const snap = await takeSnapshot(tabId, "diff");
    const preview =
      snap.ok && snap.result.type === "snapshot" && snap.result.yaml
        ? `\nCurrent page state:\n${snap.result.yaml.slice(0, 2000)}`
        : "";
    return {
      ok: false,
      error: { code: "COMMAND_TIMEOUT", message: `Timed out after ${timeoutSec}s waiting for ${missed}${preview}` },
    };
  };

  const executeBatchStep = async (
    tabId: number,
    step: BatchStep,
    watcher: TabLoadWatcher,
  ): Promise<TabActionOutcome | { ok: true }> => {
    switch (step.action) {
      case "click": {
        let targetFrameId = 0;
        if (step.ref) {
          const resolved = resolveFrameForRef(tabId, step.ref);
          if (!resolved.ok) return resolved;
          targetFrameId = resolved.frameId;
        }
        const stepLabel = step.element ? `Clicking "${step.element}"` : "Clicking";
        recordActiveFrame(tabId, targetFrameId);
        await notifyTopFrameIfSubframe(tabId, targetFrameId, "mutation", stepLabel);
        return runtime.callInFrame(tabId, targetFrameId, "click", [
          step.ref ?? null,
          step.doubleClick ?? false,
          stepLabel,
          step.selector ?? null,
        ]);
      }
      case "hover": {
        const resolved = resolveFrameForRef(tabId, step.ref);
        if (!resolved.ok) return resolved;
        const stepLabel = step.element ? `Hovering "${step.element}"` : "Hovering";
        recordActiveFrame(tabId, resolved.frameId);
        await notifyTopFrameIfSubframe(tabId, resolved.frameId, "query", stepLabel);
        return runtime.callInFrame(tabId, resolved.frameId, "hover", [step.ref, stepLabel]);
      }
      case "type": {
        const resolved = resolveFrameForRef(tabId, step.ref);
        if (!resolved.ok) return resolved;
        const stepLabel = step.element ? `Typing in "${step.element}"` : "Typing";
        recordActiveFrame(tabId, resolved.frameId);
        await notifyTopFrameIfSubframe(tabId, resolved.frameId, "mutation", stepLabel);
        return runtime.callInFrame(tabId, resolved.frameId, "type", [
          step.ref,
          step.text,
          step.submit ?? false,
          step.slowly ?? false,
          stepLabel,
        ]);
      }
      case "select": {
        const resolved = resolveFrameForRef(tabId, step.ref);
        if (!resolved.ok) return resolved;
        const stepLabel = step.element ? `Selecting in "${step.element}"` : "Selecting";
        recordActiveFrame(tabId, resolved.frameId);
        await notifyTopFrameIfSubframe(tabId, resolved.frameId, "mutation", stepLabel);
        return runtime.callInFrame(tabId, resolved.frameId, "selectOption", [step.ref, step.values, stepLabel]);
      }
      case "fill_form": {
        const groups: Array<{ frameId: number; fields: typeof step.fields }> = [];
        for (const field of step.fields) {
          const resolved = resolveFrameForRef(tabId, field.ref);
          if (!resolved.ok) return resolved;
          const prevGroup = groups[groups.length - 1];
          if (prevGroup && prevGroup.frameId === resolved.frameId) prevGroup.fields.push(field);
          else groups.push({ frameId: resolved.frameId, fields: [field] });
        }
        const stepLabel = `Filling ${step.fields.length} field${step.fields.length === 1 ? "" : "s"}`;
        for (const group of groups) {
          recordActiveFrame(tabId, group.frameId);
          await notifyTopFrameIfSubframe(tabId, group.frameId, "mutation", stepLabel);
          const res = await runtime.callInFrame(tabId, group.frameId, "fillForm", [group.fields, stepLabel]);
          if (!res.ok) return res;
        }
        return { ok: true };
      }
      case "press": {
        let targetFrameId = 0;
        if (runtime.supportsMultiFrame) {
          const focusResults = await runtime.callAllFramesIfPresent(tabId, "hasFocus", []);
          const focusedSubframe = focusResults.find((r) => r.frameId !== 0 && r.result === true);
          if (focusedSubframe) targetFrameId = focusedSubframe.frameId;
          else {
            const last = frameTables.get(tabId)?.lastActiveFrameId ?? 0;
            if (last !== 0 && frameTables.get(tabId)?.frameIdToSeq.has(last)) targetFrameId = last;
          }
        }
        await notifyTopFrameIfSubframe(tabId, targetFrameId, "mutation", `Pressing ${step.key}`);
        return runtime.callInFrame(tabId, targetFrameId, "pressKey", [step.key]);
      }
      case "wait":
        return runtime.supportsMultiFrame
          ? waitForMultiFrame(tabId, { time: step.time, text: step.text, textGone: step.textGone })
          : runtime.call(tabId, "waitFor", [step.time ?? null, step.text ?? null, step.textGone ?? null]);
      case "navigate":
        share.throwIfAborted();
        await platform.tabs.navigate(tabId, step.url);
        await watcher.waitForNavigation();
        return { ok: true };
    }
  };

  const run = async (tabId: number, command: PageCommand, validateShare?: () => CommandError | undefined): Promise<TabActionOutcome> => {
    const { kind, label } = classifyCommand(command);

    switch (command.type) {
      case "browser_snapshot": {
        const view: SnapshotView = {
          onlyInteractive: command.onlyInteractive,
          includePatterns: command.includePatterns,
          compact: command.compact,
          selector: command.selector,
          depth: command.depth,
          full: command.full,
          showIndicator: true,
        };
        const capture = await capturePage(tabId, view);
        if (!capture.ok) return { ok: false, error: capture.error };
        const filtered = Boolean(
          command.onlyInteractive ||
            command.compact ||
            command.selector ||
            command.depth !== undefined ||
            command.includePatterns?.length,
        );
        return reportPage(tabId, capture.page, {
          mode: command.delta ? "diff" : "full",
          filtered,
          view,
        });
      }

      case "browser_click":
        return pageAction(tabId, kind, label, async () => {
          let targetFrameId = 0;
          if (command.ref) {
            const resolved = resolveFrameForRef(tabId, command.ref);
            if (!resolved.ok) return resolved;
            targetFrameId = resolved.frameId;
          }
          recordActiveFrame(tabId, targetFrameId);
          await notifyTopFrameIfSubframe(tabId, targetFrameId, kind, label);
          return runtime.callInFrame(tabId, targetFrameId, "click", [
            command.ref ?? null,
            command.doubleClick ?? false,
            label,
            command.selector ?? null,
          ]);
        }, pageTextWait(command));

      case "browser_hover":
        return pageAction(tabId, kind, label, async () => {
          const resolved = resolveFrameForRef(tabId, command.ref);
          if (!resolved.ok) return resolved;
          recordActiveFrame(tabId, resolved.frameId);
          await notifyTopFrameIfSubframe(tabId, resolved.frameId, kind, label);
          return runtime.callInFrame(tabId, resolved.frameId, "hover", [command.ref, label]);
        });

      case "browser_drag":
        return pageAction(tabId, kind, label, async () => {
          const start = resolveFrameForRef(tabId, command.startRef);
          if (!start.ok) return start;
          const end = resolveFrameForRef(tabId, command.endRef);
          if (!end.ok) return end;
          if (start.frameId !== end.frameId) {
            return {
              ok: false,
              error: {
                code: "EXECUTION_FAILED",
                message: "Cannot drag between elements in different frames.",
              },
            };
          }
          recordActiveFrame(tabId, start.frameId);
          await notifyTopFrameIfSubframe(tabId, start.frameId, kind, label);
          return runtime.callInFrame(tabId, start.frameId, "drag", [
            command.startRef,
            command.endRef,
            label,
          ]);
        });

      case "browser_select_option":
        return pageAction(tabId, kind, label, async () => {
          const resolved = resolveFrameForRef(tabId, command.ref);
          if (!resolved.ok) return resolved;
          recordActiveFrame(tabId, resolved.frameId);
          await notifyTopFrameIfSubframe(tabId, resolved.frameId, kind, label);
          return runtime.callInFrame(tabId, resolved.frameId, "selectOption", [
            command.ref,
            command.values,
            label,
          ]);
        });

      case "browser_type":
        return pageAction(tabId, kind, label, async () => {
          const resolved = resolveFrameForRef(tabId, command.ref);
          if (!resolved.ok) return resolved;
          recordActiveFrame(tabId, resolved.frameId);
          await notifyTopFrameIfSubframe(tabId, resolved.frameId, kind, label);
          return runtime.callInFrame(tabId, resolved.frameId, "type", [
            command.ref,
            command.text,
            command.submit ?? false,
            command.slowly ?? false,
            label,
          ]);
        });

      case "browser_fill_form":
        return pageAction(tabId, kind, label, async () => {
          // Group contiguous fields by frame so each frame executes in a single round-trip while preserving order.
          const groups: Array<{ frameId: number; fields: typeof command.fields }> = [];
          for (const field of command.fields) {
            const resolved = resolveFrameForRef(tabId, field.ref);
            if (!resolved.ok) return resolved;
            const prevGroup = groups[groups.length - 1];
            if (prevGroup && prevGroup.frameId === resolved.frameId) {
              prevGroup.fields.push(field);
            } else {
              groups.push({ frameId: resolved.frameId, fields: [field] });
            }
          }
          for (const group of groups) {
            recordActiveFrame(tabId, group.frameId);
            await notifyTopFrameIfSubframe(tabId, group.frameId, kind, label);
            const res = await runtime.callInFrame(tabId, group.frameId, "fillForm", [group.fields, label]);
            if (!res.ok) return res;
          }
          return { ok: true };
        });

      case "browser_batch": {
        const bail = command.bail !== false;
        const startedAt = Date.now();
        const watcher = runtime.loads.watch(tabId);
        try {
          const stepErrors: string[] = [];
          for (let i = 0; i < command.steps.length; i += 1) {
            share.throwIfAborted();
            const step = command.steps[i]!;
            const res = await executeBatchStep(tabId, step, watcher);
            if (!res.ok) {
              const msg = `Step ${i + 1} (${step.action}) failed: ${res.error.message}`;
              if (bail) {
                return { ok: false, error: { code: res.error.code, message: msg } };
              }
              stepErrors.push(msg);
            }
          }
          await sleep(40);
          await watcher.waitIfLoading();
          if (!watcher.didNavigate()) {
            const capture = await capturePage(tabId);
            const navigating = watcher.didNavigate() || (!capture.ok && capture.documentReplaced);
            if (!navigating) {
              if (capture.ok) {
                const note = [...stepErrors, capture.page.note].filter(Boolean).join("\n") || undefined;
                return reportPage(tabId, { ...capture.page, note }, { mode: "diff" });
              }
              const failed: TabActionOutcome = { ok: false, error: capture.error };
              return lostAccess(failed) ? crossOriginNavigated(undefined, "Batch navigated") : failed;
            }
            await watcher.waitIfLoading();
          }
          const outcome = await reportArrival(
            tabId,
            { kind, label, startedAt, navigated: () => true },
            { prefix: "Batch navigated" },
          );
          if (outcome.ok && outcome.result.type === "snapshot" && stepErrors.length > 0) {
            const note = [...stepErrors, outcome.result.note].filter(Boolean).join("\n");
            return { ok: true, result: { ...outcome.result, note } };
          }
          return outcome;
        } finally {
          watcher.dispose();
        }
      }

      case "browser_press_key":
        return pageAction(tabId, kind, label, async () => {
          let targetFrameId = 0;
          if (runtime.supportsMultiFrame) {
            const focusResults = await runtime.callAllFramesIfPresent(tabId, "hasFocus", []);
            const focusedSubframe = focusResults.find((r) => r.frameId !== 0 && r.result === true);
            if (focusedSubframe) {
              targetFrameId = focusedSubframe.frameId;
            } else {
              const last = frameTables.get(tabId)?.lastActiveFrameId ?? 0;
              if (last !== 0 && frameTables.get(tabId)?.frameIdToSeq.has(last)) {
                targetFrameId = last;
              }
            }
          }
          await notifyTopFrameIfSubframe(tabId, targetFrameId, kind, label);
          return runtime.callInFrame(tabId, targetFrameId, "pressKey", [command.key]);
        });

      case "browser_navigate":
        return navigation(
          tabId,
          kind,
          label,
          async () => {
            share.throwIfAborted();
            await platform.tabs.navigate(tabId, command.url);
            return { ok: true };
          },
          { url: command.url, prefix: "Navigated" },
          pageTextWait(command),
        );

      case "browser_navigate_back":
      case "browser_navigate_forward": {
        const direction = command.type === "browser_navigate_back" ? "back" : "forward";
        return navigation(tabId, kind, label, () => runtime.call(tabId, "historyNav", [direction]), {
          prefix: direction === "back" ? "Navigated back" : "Navigated forward",
        }, pageTextWait(command));
      }

      case "browser_take_screenshot":
        return screenshot(tabId, command, label);

      case "browser_wait_for": {
        if (command.access) return takeSnapshot(tabId, "full");
        const res = runtime.supportsMultiFrame
          ? await waitForMultiFrame(tabId, command)
          : await runtime.call(tabId, "waitFor", [
              command.time ?? null,
              command.text ?? null,
              command.textGone ?? null,
            ]);
        if (!res.ok) return res;
        return takeSnapshot(tabId, "diff");
      }

      case "browser_evaluate": {
        let targetFrameId = 0;
        if (command.ref) {
          const resolved = resolveFrameForRef(tabId, command.ref);
          if (!resolved.ok) return resolved;
          targetFrameId = resolved.frameId;
        }
        await notifyTopFrameIfSubframe(tabId, targetFrameId, kind, label, !!command.description);
        if (platform.evaluateSnapshot) {
          return evaluateInSandbox(platform.evaluateSnapshot, runtime, tabId, targetFrameId, command, label, validateShare);
        }
        const res = await runtime.callInFrame(tabId, targetFrameId, "evaluate", [
          command.function,
          command.ref ?? null,
          label,
          !!command.description,
        ], validateShare);
        if (!res.ok) return res;
        return { ok: true, result: { type: "evaluate", valueJson: res.valueJson } };
      }

      case "browser_done": {
        const res = await runtime.call(tabId, "done", [label]);
        if (!res.ok) return res;
        return { ok: true, result: { type: "done" } };
      }
    }
  };

  return run;
}
