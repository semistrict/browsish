/**
 * @loopin/browser-agent/popup — the loopin popup UI. A host's popup page sets
 * `<meta name="color-scheme" content="light dark">` and calls `mountPopup(host)` from its module
 * script; a page with other content passes a shadow root to mount it in. The markup and styles
 * come with this module.
 */
export { mountPopup } from "./popup-view";
export { formatTabShareId } from "@loopin/protocol";
export { siteAccessOriginsFor } from "../site-access";
export type {
  BrowsishPermissionStatus,
  BrowsishPopupBridge,
  HostAccountOffer,
  HostAccountPopupBridge,
  IframeOriginPermission,
  IframePermissionsPopupBridge,
  PopupHost,
  SitePermissionStatus,
  SitePermissionsPopupBridge,
} from "./popup-host";
export type { AgentRequest, AgentResponse, AgentStateSnapshot } from "../agent-api";
export type { TabInfo } from "../platform";
