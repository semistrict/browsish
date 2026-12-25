/**
 * @loopin/browser-agent/popup — the loopin popup UI. A host's popup page sets
 * `<meta name="color-scheme" content="light dark">` and calls `mountPopup(host)` from its module
 * script; the markup and styles come with this module.
 */
export { mountPopup } from "./popup-view";
export { siteAccessOriginsFor } from "../site-access";
export type {
  BrowsishPermissionStatus,
  BrowsishPopupBridge,
  IframeOriginPermission,
  IframePermissionsPopupBridge,
  PopupHost,
  SitePermissionStatus,
  SitePermissionsPopupBridge,
} from "./popup-host";
export type { AgentRequest, AgentResponse, AgentStateSnapshot } from "../agent-api";
export type { TabInfo } from "../platform";
