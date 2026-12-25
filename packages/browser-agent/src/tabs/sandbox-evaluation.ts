import type { CommandError, TabCommand } from "@loopin/protocol";
import type { BrowserPlatform } from "../platform";
import type { PageRuntimeClient } from "./page-runtime-client";
import type { TabActionOutcome } from "./tab-actions";

/** Bind one invocation to its original share, document, frame and lifetime. */
export async function evaluateInSandbox(
  evaluate: NonNullable<BrowserPlatform["evaluateSnapshot"]>,
  runtime: PageRuntimeClient,
  tabId: number,
  frameId: number,
  command: Extract<TabCommand, { type: "browser_evaluate" }>,
  label: string,
  validateShare?: () => CommandError | undefined,
): Promise<TabActionOutcome> {
  const capture = await runtime.callInFrame(tabId, frameId, "captureEvaluation", [command.ref ?? null, label, !!command.description], validateShare);
  if (!capture.ok) return capture;
  const { documentId, snapshot } = capture;
  let closed = false;
  const validate = (): CommandError | undefined => closed
    ? { code: "EVAL_ERROR", message: "Evaluation ended." }
    : validateShare?.();

  try {
    const { valueJson, highlights } = await evaluate(command.function, snapshot, {
      async query(selector, all) {
        const result = await runtime.callInFrame(tabId, frameId, "queryElements", [documentId, selector, all], validate);
        if (!result.ok) throw new Error(result.error.message);
        if (!Array.isArray(result.ids) || result.ids.length > 500 ||
            !result.ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
          throw new Error("Invalid element list.");
        }
        return result.ids;
      },
      async act(id, action) {
        const result = await runtime.callInFrame(tabId, frameId, "actOnElement", [documentId, id, action], validate);
        if (!result.ok) throw new Error(result.error.message);
        if (result.value !== null && typeof result.value !== "string") throw new Error("Invalid element result.");
        return result.value;
      },
    });
    closed = true;
    const error = validateShare?.();
    if (error) return { ok: false, error };
    if (highlights.length) {
      const applied = await runtime.callInFrame(tabId, frameId, "highlight", [documentId, highlights], validateShare);
      if (!applied.ok) return applied;
    }
    return { ok: true, result: { type: "evaluate", valueJson } };
  } catch (err) {
    const error = validateShare?.();
    if (error) return { ok: false, error };
    return { ok: false, error: { code: "EVAL_ERROR", message: err instanceof Error ? err.message : String(err) } };
  } finally {
    closed = true;
  }
}
