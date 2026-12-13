import { z } from "zod";
import type { CommandError } from "./commands";
import { isBrowserPrefix } from "./ids";

/** The browser's short address is also the first character of its tab share IDs. */
export const BrowserPrefixSchema = z.string().trim().toLowerCase().refine(isBrowserPrefix, "Invalid browser ID");

/** Absent on clients that predate evaluation discovery. */
export const EvaluationApiSchema = z.string().regex(/^[a-z0-9-]{1,64}$/);

export const ConnectedBrowserSchema = z.object({
  browserPrefix: BrowserPrefixSchema,
  browserName: z.string().min(1),
  evaluationApi: EvaluationApiSchema.optional(),
});
export type ConnectedBrowser = z.infer<typeof ConnectedBrowserSchema>;

/** Shared by hosted and encrypted routing. Never guess across profiles or devices. */
export function selectBrowser<T extends ConnectedBrowser>(
  browsers: readonly T[],
  prefix?: string,
): { ok: true; browser: T } | { ok: false; error: CommandError } {
  if (prefix === undefined && browsers.length > 1) {
    const choices = browsers.map((b) => `${b.browserPrefix} (${b.browserName})`).join(", ");
    return {
      ok: false,
      error: { code: "INVALID_COMMAND", message: `Choose a browser by ID from ${choices}.` },
    };
  }
  const browser = prefix === undefined
    ? browsers[0]
    : browsers.find((b) => b.browserPrefix === prefix.trim().toLowerCase());
  if (browser) return { ok: true, browser };
  return {
    ok: false,
    error: {
      code: "EXTENSION_OFFLINE",
      message: prefix === undefined
        ? "No browser is available. Sign in to loopin in a browser first."
        : `Browser '${prefix}' is unavailable. List connected browsers to choose another.`,
    },
  };
}
