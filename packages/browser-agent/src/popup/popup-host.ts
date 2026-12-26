import type { AgentRequest, AgentResponse } from "../agent-api";
import type { TabInfo } from "../platform";
import type { TabDescriptor } from "../state/store";

export interface BrowsishPermissionStatus {
  granted: boolean;
  pattern: string;
  siteDomain: string;
}

/**
 * Chrome-specific popup bridge for Browsish handoff: checks/requests per-site optional host
 * permission inside the popup click gesture and stages the pending handoff in session storage so
 * the background service worker can complete it via `chrome.permissions.onAdded` when macOS Chrome
 * dismisses the popup to show the native permission sheet.
 */
export interface BrowsishPopupBridge {
  checkPermission(url: string): Promise<BrowsishPermissionStatus>;
  stagePendingHandoff(
    handoffId: string,
    tab: TabDescriptor,
    pattern: string,
    siteDomain: string,
  ): Promise<void>;
  clearPendingHandoff(handoffId?: string): Promise<void>;
  /** Must be invoked synchronously inside a click gesture (no preceding await). */
  requestPermission(pattern: string): Promise<boolean>;
}

export interface IframeOriginPermission {
  origin: string;
  pattern: string;
  host: string;
  granted: boolean;
}

export interface SitePermissionStatus {
  host: string;
  origins: string[];
  granted: boolean;
}

/**
 * Chrome-specific popup bridge for opting a shared tab's site into persistent host permission
 * so access survives OAuth bounces, redirects, and Memory Saver reloads.
 */
export interface SitePermissionsPopupBridge {
  /** Checks whether persistent host permission is already granted for `url`. Never prompts. */
  check(url: string): Promise<SitePermissionStatus>;
  /** Must be invoked synchronously inside the user's click gesture (no preceding await). */
  request(origins: readonly string[]): Promise<boolean>;
  /** Revokes persistent host permission for `origins`. */
  remove(origins: readonly string[]): Promise<boolean>;
}

/**
 * Chrome-specific popup bridge for opting into cross-origin embedded frame access on a shared tab.
 * Never opens Chrome's permission prompt automatically — the popup always renders its own inline
 * confirmation first, and only calls `requestOrigin` when the user clicks Continue.
 */
export interface IframePermissionsPopupBridge {
  /** Checks whether optional host permission is already granted for each origin. Never prompts. */
  checkOrigins(origins: readonly string[]): Promise<IframeOriginPermission[]>;
  /** Must be invoked synchronously inside the user's Continue click gesture (no preceding await). */
  requestOrigin(pattern: string): Promise<boolean>;
}

/** What a popup shows while its host has the agent signed out, and the way to sign it in. */
export interface HostAccountOffer {
  title: string;
  text: string;
  actionLabel: string;
  /** Runs from the click on the action; the popup re-renders once it settles. */
  act(): Promise<void>;
}

/**
 * Popup bridge for agents their host signs in (`BrowserPlatform.hostAccount`). It takes the place
 * of loopin's own sign-in, and leaves out local mode, encryption and pairing, which such agents
 * do not have.
 */
export interface HostAccountPopupBridge {
  /** What to offer now; asked on each render while the agent is signed out. */
  offer(): HostAccountOffer;
  /** Signs the agent out, so it shares nothing. */
  turnOff(): Promise<void>;
}

/** What the page showing the popup provides (Chrome: the action popup; Mac: a popover web view). */
export interface PopupHost {
  /** URL of the 48px loopin icon shown in the header, resolvable from the popup page. */
  readonly brandIconUrl: string;
  /** Sends a request to the agent core (its `AgentChannel.onRequest` handler) and returns the answer. */
  request(request: AgentRequest): Promise<AgentResponse>;
  /** The tab the popup was opened over: the active tab of the current window. */
  getActiveTab(): Promise<TabInfo | null>;
  /** Brings a shared tab to the front: selects it and focuses its window. */
  showTab(tabId: number, windowId?: number): Promise<void>;
  /** Puts `text` on the system clipboard (called from a click on a Copy button). */
  copyText(text: string): Promise<void>;
  /** Dismisses the popup (after the share link is copied, so the user can paste it). */
  close(): Promise<void>;
  /** Calls `listener` whenever the agent's persisted state changes, so the popup re-renders. */
  onStateChanged(listener: () => void): void;
  /** Request one site synchronously from the user's Allow click. Chrome can dismiss the popup during confirmation. */
  requestSiteAccess?(site: string): Promise<boolean>;
  /** Set where the host signs the agent in with its own account. */
  hostAccount?: HostAccountPopupBridge;
  /** Optional (Browsish): the tab's ID for CLIs that reach the browser without loopin's relay. */
  directShareId?(tab: TabInfo): string | null;
  /** Optional (Chrome extension): enables persistent per-site host access toggle for shared tabs. */
  sitePermissions?: SitePermissionsPopupBridge;
  /** Optional (Chrome extension): enables the "Open in Browsish" handoff row for shared tabs. */
  browsishHandoff?: BrowsishPopupBridge;
  /** Optional (Chrome extension): enables opt-in host permission grants for blocked cross-origin iframes. */
  iframePermissions?: IframePermissionsPopupBridge;
}
