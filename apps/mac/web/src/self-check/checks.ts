/**
 * A tiny check runner for the app's `--self-check` mode. Only loaded (by dynamic import) when the
 * app runs a self-check, never in normal use.
 */
import type { JSONValue } from "../host-bridge";

export type CheckResult = { ok: true; value: JSONValue } | { ok: false; error: string };

export class Checks {
  readonly results: Record<string, CheckResult> = {};

  /** Runs `fn` and records its value, or its error, under `name`. */
  async run<T>(name: string, fn: () => Promise<T> | T): Promise<T | undefined> {
    try {
      const value = await fn();
      this.results[name] = { ok: true, value: toJSONValue(value) };
      return value;
    } catch (error) {
      this.results[name] = { ok: false, error: error instanceof Error ? error.message : String(error) };
      return undefined;
    }
  }

  summary(): { total: number; passed: string[]; failed: string[] } {
    const entries = Object.entries(this.results);
    return {
      total: entries.length,
      passed: entries.filter(([, r]) => r.ok).map(([name]) => name),
      failed: entries.filter(([, r]) => !r.ok).map(([name]) => name),
    };
  }
}

const toJSONValue = (value: unknown): JSONValue =>
  value === undefined ? null : (JSON.parse(JSON.stringify(value)) as JSONValue);

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

/**
 * Resolves once `subscribe`'s callback receives a value `accept` returns non-undefined for.
 * Rejects after `deadlineMs` so a broken path fails its check instead of hanging the report; the
 * deadline is never what makes a check pass.
 */
export function nextMatch<E, R>(
  subscribe: (listener: (event: E) => void) => () => void,
  accept: (event: E) => R | undefined,
  what: string,
  deadlineMs = 30_000,
): Promise<R> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`${what}: not observed within ${deadlineMs / 1000}s`));
    }, deadlineMs);
    const unsubscribe = subscribe((event) => {
      const result = accept(event);
      if (result === undefined) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(result);
    });
  });
}

/** Decodes a base64 image and measures it: its size and how many distinct (coarse) colors it has. */
export async function measureImage(base64: string, mimeType: string) {
  const img = new Image();
  img.src = `data:${mimeType};base64,${base64}`;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2d canvas");
  ctx.drawImage(img, 0, 0);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const colors = new Set<string>();
  for (let i = 0; i < data.length; i += 4 * 97) {
    colors.add(`${data[i]! >> 4},${data[i + 1]! >> 4},${data[i + 2]! >> 4}`);
  }
  return { width: img.naturalWidth, height: img.naturalHeight, distinctColors: colors.size, base64Length: base64.length };
}
