import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { startAgent, type LocalRelayHost, type PendingDeviceLogin } from "@loopin/browser-agent";
import { createDesktopPlatform } from "./desktop-platform";
import { createFileKeyValueStorage } from "./file-storage";
import { resolveHostBinary, resolveUiDir } from "./host-binary";
import { LoopinHostClient } from "./host-client";
import { defaultBrowserProfileDir } from "./profile";
import { loadBrowserSession, saveBrowserSession } from "./session-store";

export function openInSystemBrowser(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface LaunchDesktopBrowserOptions {
  /** Initial URL(s) to open. When omitted, restores the previous browsing session. */
  urls?: readonly string[];
  /** Named persistent profile (each gets its own cookies, logins, storage, and tabs). */
  profile?: string;
  /** Explicit profile directory path (overrides `profile`). */
  profileDir?: string;
  /** Relay origin override (defaults to Loopin backend). */
  backendUrl?: string;
  /** Bouncer issuer override. */
  bouncerIssuer?: string;
  /** Do not restore previously open tabs when `urls` is empty. */
  noRestore?: boolean;
  /** Disable automatic login at startup when signed out (defaults to automatic login on non-hidden runs). */
  noAutoLogin?: boolean;
  /** Override how auth URLs open in the user's real browser (defaults to OS `open`/`start`/`xdg-open`). */
  openExternalUrl?: (url: string) => Promise<void> | void;
  /** Called when automatic or manual device login begins. */
  onDeviceLoginStarted?: (pending: PendingDeviceLogin) => void;
  /** Explicit host binary path override. */
  binaryPath?: string;
  /** Explicit browser UI asset directory override. */
  uiDir?: string;
  /** Base directory used to resolve bundled assets (e.g. `import.meta.dirname` of CLI). */
  resolveFromDir?: string;
  /** Start directly in local (same-machine) mode without Bouncer sign-in. */
  localMode?: boolean;
  /** The relay `localMode` connects to. Defaults to the one this profile used last. */
  localRelayUrl?: string;
  /** Optional trusted local-relay bootstrapper (auto-starts 127.0.0.1 relay & pairs this browser). */
  localRelay?: LocalRelayHost;
  /** Start hidden (used by automated tests). */
  hidden?: boolean;
}

export interface RunningDesktopBrowser {
  host: LoopinHostClient;
  profileDir: string;
  closed: Promise<number | null>;
  close(): Promise<void>;
}

/**
 * Launches the cross-platform native Loopin browser window and runs `@loopin/browser-agent`
 * in-process against it, with persistent cookies, logins, web storage, and tab restore.
 */
export async function launchDesktopBrowser(
  options: LaunchDesktopBrowserOptions = {},
): Promise<RunningDesktopBrowser> {
  const fromDir = options.resolveFromDir ?? import.meta.dirname;
  const binaryPath = options.binaryPath ?? resolveHostBinary(fromDir);
  const uiDir = options.uiDir ?? resolveUiDir(fromDir);
  const profileDir = options.profileDir ?? defaultBrowserProfileDir(options.profile);

  const storagePath = join(profileDir, "storage.json");
  const sessionPath = join(profileDir, "session.json");

  const restoredUrls = options.noRestore ? [] : loadBrowserSession(sessionPath).urls;
  const initialUrls =
    options.urls && options.urls.length > 0
      ? [...options.urls]
      : restoredUrls.length > 0
        ? restoredUrls
        : ["about:blank"];

  const host = new LoopinHostClient({
    binaryPath,
    uiDir,
    profileDir,
    profileId: options.profile ? `profile:${options.profile}:${profileDir}` : profileDir,
    initialUrls,
    hidden: options.hidden,
  });

  const storage = createFileKeyValueStorage(storagePath, () => {
    void host.call("popup.notifyStateChanged").catch(() => {});
  });

  const openExternal =
    options.openExternalUrl ??
    ((url: string) => {
      openInSystemBrowser(url);
    });

  const platform = createDesktopPlatform({
    bridge: host,
    storage,
    loadPageRuntime: () => readFile(join(uiDir, "page-runtime.js"), "utf8"),
    openExternalUrl: openExternal,
    autoLoginOnStart: !options.localMode && !options.noAutoLogin && !options.hidden,
    onDeviceLoginStarted: options.onDeviceLoginStarted,
    localRelay: options.localRelay,
  });

  await host.ready;

  // Start the shared Loopin browser agent connected to the native browser tabs.
  const agent = startAgent(platform, {
    ...(options.backendUrl ? { backendUrl: options.backendUrl } : {}),
    ...(options.bouncerIssuer ? { bouncerIssuer: options.bouncerIssuer } : {}),
  });

  if (options.localMode) {
    await agent.ready;
    await agent.handleRequest({
      type: "local_enable",
      ...(options.localRelayUrl ? { localRelayUrl: options.localRelayUrl } : {}),
    });
  }

  // Persist open HTTP(S) tabs as the user browses so reopening restores their session.
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleSessionSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void host
        .call("tabs.list")
        .then((tabs) => {
          saveBrowserSession(
            sessionPath,
            tabs.map((t) => t.url ?? ""),
          );
        })
        .catch(() => {});
    }, 300);
  };

  const unsubUpdated = host.on("tabs.updated", ({ changeInfo }) => {
    if (changeInfo.url || changeInfo.status === "complete") {
      scheduleSessionSave();
    }
  });
  const unsubRemoved = host.on("tabs.removed", () => {
    scheduleSessionSave();
  });

  const cleanup = () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    unsubUpdated();
    unsubRemoved();
    agent.stop();
  };

  const closed = host.closed.then((code) => {
    cleanup();
    return code;
  });

  return {
    host,
    profileDir,
    closed,
    async close() {
      // Save final tab list before quitting.
      try {
        const tabs = await host.call("tabs.list");
        saveBrowserSession(
          sessionPath,
          tabs.map((t) => t.url ?? ""),
        );
      } catch {
        // Ignore if host already exited.
      }
      await host.quit();
      await closed;
    },
  };
}
