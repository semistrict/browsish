import type { CommandError } from "@loopin/protocol";
import type { ActivityKind } from "../state/activity";
import type { BrowserTabs, FrameCallResult, PageScripting } from "../platform";
import {
  PAGE_RUNTIME_VERSION,
  type LoopinPageRuntime,
  type PageRuntimeMethod,
} from "../page/runtime-api";
import { createTabLoads, type TabLoads } from "./tab-loads";

type RuntimeResult<M extends PageRuntimeMethod> = Awaited<ReturnType<LoopinPageRuntime[M]>>;

/** Typed calls into a tab's `window.__loopin`, injecting the runtime when missing or stale. */
export interface PageRuntimeClient {
  /** The tabs' page loads, which every call below waits out first. */
  readonly loads: TabLoads;
  /** Whether the underlying host supports scripting subframes. */
  readonly supportsMultiFrame: boolean;
  /** Waits out a load in progress, ensures a current runtime in the top frame, then calls `method`. */
  call<M extends PageRuntimeMethod>(
    tabId: number,
    method: M,
    args: Parameters<LoopinPageRuntime[M]>,
  ): Promise<RuntimeResult<M>>;
  /**
   * Waits out a load in progress, ensures a current runtime in the top frame and every accessible
   * subframe, and returns their frame IDs (with `0` first).
   */
  ensureAllFrames(tabId: number): Promise<number[]>;
  /**
   * Calls `method` in a specific `frameId` (`0` = top frame), assuming the runtime is already
   * ensured (or ensuring the top frame when `frameId === 0`).
   */
  callInFrame<M extends PageRuntimeMethod>(
    tabId: number,
    frameId: number,
    method: M,
    args: Parameters<LoopinPageRuntime[M]>,
    validateShare?: () => CommandError | undefined,
  ): Promise<RuntimeResult<M>>;
  /** Calls `method` in every accessible frame that already holds a runtime. Best-effort. */
  callAllFramesIfPresent<M extends PageRuntimeMethod>(
    tabId: number,
    method: M,
    args: Parameters<LoopinPageRuntime[M]>,
  ): Promise<FrameCallResult[]>;
  /** Re-shows recent agent activity in the page's top pill. Best-effort. */
  syncRecentActivity(tabId: number, kind: ActivityKind, at: number, label?: string, described?: boolean): Promise<void>;
  /** Hides or shows an overlay already on the page (across all frames), never injecting one. Best-effort. */
  setOverlayHidden(tabId: number, hidden: boolean): Promise<void>;
  /** Whether any frame loopin has worked in is on one of `hosts`. Best-effort. */
  hasFrameOn(tabId: number, hosts: readonly string[]): Promise<boolean>;
  /** Fails what is under way in any frame with `reason`, before it does anything more. Best-effort. */
  stopActions(tabId: number, reason: CommandError): Promise<void>;
  /**
   * Removes an overlay already on the page (across all frames) and ends what is waiting there. With
   * a `farewell`, the top frame shows that to the user for a moment, also if loopin never did
   * anything on the page. Best-effort.
   */
  destroyOverlay(tabId: number, farewell?: string): Promise<void>;
  /**
   * The same calls on behalf of one share: once `share` aborts, they reach no page any more, even
   * if the user has shared the same tab again. From `loadsUntil` on, they no longer wait for a page
   * that is loading, and work with it as it is.
   */
  during(share: AbortSignal, loadsUntil?: number): PageRuntimeClient;
}

export function createPageRuntimeClient(platform: {
  tabs: BrowserTabs;
  scripting: PageScripting;
}): PageRuntimeClient {
  const loads = createTabLoads(platform.tabs);
  return bindToShare(platform, loads);
}

function bindToShare(
  platform: { tabs: BrowserTabs; scripting: PageScripting },
  loads: TabLoads,
  share?: AbortSignal,
  loadsUntil?: number,
): PageRuntimeClient {
  const { scripting } = platform;
  const supportsMultiFrame = typeof scripting.ensureAllFrames === "function";

  /** Waits out a load, during which sharing may have ended. */
  const whenLoaded = async (tabId: number): Promise<void> => {
    await loads.waitIfLoading(tabId, loadsUntil);
    share?.throwIfAborted();
  };

  const ensureRuntime = async (tabId: number): Promise<void> => {
    await whenLoaded(tabId);
    await scripting.ensureRuntime(tabId, PAGE_RUNTIME_VERSION);
  };

  const ensureAllFrames = async (tabId: number): Promise<number[]> => {
    await whenLoaded(tabId);
    if (scripting.ensureAllFrames) {
      return scripting.ensureAllFrames(tabId, PAGE_RUNTIME_VERSION);
    }
    await scripting.ensureRuntime(tabId, PAGE_RUNTIME_VERSION);
    return [0];
  };

  /** Calls a method only if a runtime is already present, swallowing every failure. */
  const callIfPresentAllFrames = async (
    tabId: number,
    method: PageRuntimeMethod,
    args: unknown[],
  ): Promise<FrameCallResult[]> => {
    try {
      share?.throwIfAborted();
      if (scripting.callAllFramesIfPresent) {
        return await scripting.callAllFramesIfPresent(tabId, method, args);
      }
      const result = await scripting.callRuntime(tabId, method, args, "skip");
      return result === undefined ? [] : [{ frameId: 0, result }];
    } catch {
      // Best-effort only; the tab may have closed or become unscriptable
      return [];
    }
  };

  const callInFrame = async <M extends PageRuntimeMethod>(
    tabId: number,
    frameId: number,
    method: M,
    args: Parameters<LoopinPageRuntime[M]>,
    validateShare?: () => CommandError | undefined,
  ): Promise<RuntimeResult<M>> => {
    if (frameId === 0) {
      await ensureRuntime(tabId);
    }
    share?.throwIfAborted();
    // Waiting for the document may have outlived the original share.
    const error = validateShare?.();
    if (error) return { ok: false, error } as RuntimeResult<M>;
    const result = await scripting.callRuntime(
      tabId,
      method,
      args,
      "error",
      frameId === 0 ? undefined : frameId,
    );
    return (result ?? {
      ok: false,
      error: { code: "EXECUTION_FAILED", message: `No result returned from runtime.${method}` },
    }) as RuntimeResult<M>;
  };

  const call = async <M extends PageRuntimeMethod>(
    tabId: number,
    method: M,
    args: Parameters<LoopinPageRuntime[M]>,
  ): Promise<RuntimeResult<M>> => callInFrame(tabId, 0, method, args);

  const client: PageRuntimeClient = {
    loads,
    supportsMultiFrame,
    call,
    ensureAllFrames,
    callInFrame,
    callAllFramesIfPresent: (tabId, method, args) => callIfPresentAllFrames(tabId, method, args),

    async syncRecentActivity(tabId, kind, at, label, described) {
      try {
        await client.call(tabId, "syncRecent", [kind, at, label, described ?? false]);
      } catch {
        // Best-effort only (e.g. tab navigated cross-origin or closed)
      }
    },

    async setOverlayHidden(tabId, hidden) {
      await callIfPresentAllFrames(tabId, "setOverlayHidden", [hidden]);
    },

    async hasFrameOn(tabId, hosts) {
      const frames = await callIfPresentAllFrames(tabId, "isOnSite", [hosts]);
      return frames.some(({ result }) => result === true);
    },

    async stopActions(tabId, reason) {
      await callIfPresentAllFrames(tabId, "stopActions", [reason]);
    },

    async destroyOverlay(tabId, farewell) {
      if (farewell) await scripting.ensureRuntime(tabId, PAGE_RUNTIME_VERSION).catch(() => undefined);
      await callIfPresentAllFrames(tabId, "destroyOverlay", farewell ? [farewell] : []);
    },

    during: (nextShare, nextLoadsUntil) => bindToShare(platform, loads, nextShare, nextLoadsUntil),
  };
  return client;
}
