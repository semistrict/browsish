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
  /**
   * Removes an overlay already on the page (across all frames), never injecting one, and ends what
   * is waiting there. The top frame shows `farewell` to the user for a moment. Best-effort.
   */
  destroyOverlay(tabId: number, farewell?: string): Promise<void>;
  /**
   * Refuses every further call into a tab that is no longer shared, so that a command still under
   * way there goes no further, until `unblock`.
   */
  block(tabId: number): void;
  unblock(tabId: number): void;
}

export function createPageRuntimeClient(platform: {
  tabs: BrowserTabs;
  scripting: PageScripting;
}): PageRuntimeClient {
  const { tabs, scripting } = platform;
  const loads = createTabLoads(tabs);
  const supportsMultiFrame = typeof scripting.ensureAllFrames === "function";

  const blocked = new Set<number>();
  const refuseBlocked = (tabId: number): void => {
    if (blocked.has(tabId)) throw new Error("The tab is no longer shared.");
  };
  /** Waits out a load, during which sharing may have ended. */
  const whenLoaded = async (tabId: number): Promise<void> => {
    await loads.waitIfLoading(tabId);
    refuseBlocked(tabId);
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
    refuseBlocked(tabId);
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

    async destroyOverlay(tabId, farewell) {
      await callIfPresentAllFrames(tabId, "destroyOverlay", farewell ? [farewell] : []);
    },

    block(tabId) {
      blocked.add(tabId);
    },
    unblock(tabId) {
      blocked.delete(tabId);
    },
  };
  return client;
}
