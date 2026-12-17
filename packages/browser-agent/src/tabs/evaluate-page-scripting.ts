import type { FrameCallResult, PageScripting } from "../platform";
import { invokePageRuntime, isPageRuntimeCurrent } from "../page/page-functions";

/**
 * Runs `functionBody` in the page world of `frameId` (default `0`, the tab's main frame) as the
 * body of an async function whose parameters are the keys of `args` (WKWebView's
 * `callAsyncJavaScript` contract), awaits it, and resolves with its JSON result.
 */
export type EvaluateInPage = (
  tabId: number,
  functionBody: string,
  args: Record<string, unknown>,
  frameId?: number,
) => Promise<unknown>;

export interface EvaluatePageScriptingOptions {
  evaluate: EvaluateInPage;
  /** Source of the built `page-runtime.js`, run as-is in the page world when a frame lacks it. */
  runtimeSource: string | (() => Promise<string>);
  /** Optional: returns known frame IDs for `tabId` (with `0` for the main frame). */
  listFrames?: (tabId: number) => Promise<number[]>;
}

/** A function body that applies the self-contained page function `fn` to the `args` array. */
const callBody = (fn: (...args: never[]) => unknown): string => `return await (${fn.toString()})(...args);`;

/**
 * `PageScripting` for hosts whose primitive is evaluating a function body in a tab's page world.
 * Such hosts report the overlay's Stop event themselves (see `AgentChannel.onStopRequested`).
 */
export function createEvaluatePageScripting(options: EvaluatePageScriptingOptions): PageScripting {
  const { evaluate, listFrames } = options;
  const runtimeSource = (): Promise<string> =>
    typeof options.runtimeSource === "string"
      ? Promise.resolve(options.runtimeSource)
      : options.runtimeSource();

  const ensureInFrame = async (tabId: number, version: number, frameId?: number): Promise<void> => {
    const current = await evaluate(tabId, callBody(isPageRuntimeCurrent), { args: [version] }, frameId);
    if (current !== true) await evaluate(tabId, await runtimeSource(), {}, frameId);
  };

  const scripting: PageScripting = {
    async ensureRuntime(tabId, version) {
      await ensureInFrame(tabId, version, 0);
    },

    callRuntime(tabId, method, args, whenMissing, frameId) {
      return evaluate(tabId, callBody(invokePageRuntime), { args: [method, args, whenMissing] }, frameId);
    },
  };

  if (listFrames) {
    scripting.ensureAllFrames = async (tabId, version) => {
      await ensureInFrame(tabId, version, 0);
      let frameIds: number[];
      try {
        frameIds = await listFrames(tabId);
      } catch {
        return [0];
      }
      const subframes = frameIds.filter((id) => id !== 0);
      const accessible: number[] = [0];
      await Promise.all(
        subframes.map(async (frameId) => {
          try {
            await ensureInFrame(tabId, version, frameId);
            accessible.push(frameId);
          } catch {
            // Subframe may have navigated, closed, or be a restricted document; skip it.
          }
        }),
      );
      return accessible;
    };

    scripting.callAllFramesIfPresent = async (tabId, method, args) => {
      let frameIds: number[];
      try {
        frameIds = await listFrames(tabId);
      } catch {
        frameIds = [0];
      }
      const uniqueIds = frameIds.includes(0) ? frameIds : [0, ...frameIds];
      const settled = await Promise.all(
        uniqueIds.map(async (frameId): Promise<FrameCallResult | null> => {
          try {
            const result = await evaluate(
              tabId,
              callBody(invokePageRuntime),
              { args: [method, args, "skip"] },
              frameId,
            );
            return { frameId, result };
          } catch {
            return null;
          }
        }),
      );
      return settled.filter((item): item is FrameCallResult => item !== null);
    };
  }

  return scripting;
}
