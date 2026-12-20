import { homedir } from "node:os";
import { join } from "node:path";

function sanitizeProfileName(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "default";
}

/**
 * OS-standard persistent browser profile directory (cookies, logins, web storage, tabs, Loopin keys).
 */
export function defaultBrowserProfileDir(
  profileName?: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.LOOPIN_BROWSER_PROFILE_DIR?.trim()) {
    return env.LOOPIN_BROWSER_PROFILE_DIR.trim();
  }

  let base: string;
  if (platform === "darwin") {
    base = join(homedir(), "Library", "Application Support", "Loopin", "browser");
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
    base = join(localAppData, "Loopin", "browser");
  } else {
    const xdgData = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
    base = join(xdgData, "loopin", "browser");
  }

  const safe = profileName ? sanitizeProfileName(profileName) : "default";
  return safe === "default" ? base : join(base, "profiles", safe);
}
