/**
 * Functions a host runs inside a tab's page world to talk to `window.__loopin`.
 *
 * Each one must stay self-contained (no imports, no outer variables), because hosts ship it
 * into the page by source: Chrome passes it as `chrome.scripting.executeScript({ func, args })`,
 * and evaluate-based hosts send `fn.toString()` (see `evaluate-page-scripting.ts`).
 */

/** What a runtime call does when `window.__loopin` (or the method) is missing. */
export type WhenRuntimeMissing = "error" | "skip";

/** Whether the page world holds a loopin runtime of exactly `expectedVersion`. */
export function isPageRuntimeCurrent(expectedVersion: number): boolean {
  const runtime = (window as Window & { __loopin?: { version?: unknown } }).__loopin;
  return runtime?.version === expectedVersion;
}

/**
 * Calls `window.__loopin[method](...args)`, awaiting it. A thrown error becomes an
 * `EXECUTION_FAILED` result. A missing runtime yields that result too, or `undefined` for "skip".
 */
export async function invokePageRuntime(
  method: string,
  args: unknown[],
  whenMissing: WhenRuntimeMissing,
): Promise<unknown> {
  const runtime = (window as Window & { __loopin?: Record<string, unknown> }).__loopin;
  const fn = runtime?.[method];
  if (typeof fn !== "function") {
    if (whenMissing === "skip") return undefined;
    return {
      ok: false,
      error: {
        code: "EXECUTION_FAILED",
        message: `loopin page runtime method "${method}" is unavailable`,
      },
    };
  }
  try {
    return await (fn as (...a: unknown[]) => unknown).apply(runtime, args);
  } catch (err) {
    return {
      ok: false,
      error: {
        code: "EXECUTION_FAILED",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}
