import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface SavedBrowserSession {
  urls: string[];
}

function isRestorableUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    // Never restore one-shot OAuth device authorization pages with expired codes.
    if (
      parsed.pathname === "/device" &&
      (parsed.searchParams.has("code") || parsed.searchParams.has("user_code"))
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

/** Loads previously open HTTP(S) tabs so reopening `loopin browser` restores your session. */
export function loadBrowserSession(filePath: string): SavedBrowserSession {
  if (!existsSync(filePath)) return { urls: [] };
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<SavedBrowserSession>;
    const urls = Array.isArray(raw.urls)
      ? raw.urls.filter((u): u is string => typeof u === "string" && isRestorableUrl(u))
      : [];
    return { urls };
  } catch {
    return { urls: [] };
  }
}

export function saveBrowserSession(filePath: string, urls: readonly string[]): void {
  const clean = urls.filter(isRestorableUrl);
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify({ urls: clean }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmpPath, filePath);
}
