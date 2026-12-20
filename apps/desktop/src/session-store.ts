import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface SavedBrowserSession {
  urls: string[];
}

function isRestorableUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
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
