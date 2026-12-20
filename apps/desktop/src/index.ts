export { classifyDesktopError, isTransientDesktopNavigationError } from "./desktop-errors";
export {
  createDesktopPlatform,
  DESKTOP_BROWSER_NAME,
  DESKTOP_DISTRIBUTION,
  type DesktopPlatformOptions,
} from "./desktop-platform";
export { createFileKeyValueStorage } from "./file-storage";
export {
  hostBinaryName,
  hostPlatformPackageName,
  resolveHostBinary,
  resolveUiDir,
} from "./host-binary";
export {
  LoopinHostClient,
  type HostBridgeLike,
  type HostEventName,
  type HostEvents,
  type HostMethod,
  type HostMethods,
  type IndicatorState,
  type JSONValue,
  type SpawnHostOptions,
} from "./host-client";
export {
  launchDesktopBrowser,
  openInSystemBrowser,
  type LaunchDesktopBrowserOptions,
  type RunningDesktopBrowser,
} from "./launch";
export { defaultBrowserProfileDir } from "./profile";
export {
  loadBrowserSession,
  saveBrowserSession,
  type SavedBrowserSession,
} from "./session-store";
