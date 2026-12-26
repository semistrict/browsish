/**
 * What a browser host provides so the shared loopin agent can run in it.
 *
 * The Chrome extension implements this over `chrome.*`; the native Mac browser implements it over
 * an async message bridge from a hidden web view to Swift. Every member is expressible with: JSON
 * key/value storage, tab queries/updates/events, `callAsyncJavaScript`-style evaluation in a
 * tab's page world, viewport screenshots, and native toolbar rendering.
 */
import type {
  CommandError,
  LocalBridgeInitRequest,
  LocalBridgeInitResponse,
  SessionHandoffPayload,
} from "@loopin/protocol";
import type { AgentRequest, AgentResponse, BrowsishHandoffProgress } from "./agent-api";
import type { EvaluationSnapshot, EvaluationOutput, EvaluationBridge } from "./page/evaluation-snapshot";
import type { ToolbarVisualState } from "./state/activity";
import type { PendingDeviceLogin, TabDescriptor } from "./state/store";

export type Unsubscribe = () => void;

// -----------------------------------------------------------------------------
// Capabilities
// -----------------------------------------------------------------------------

/**
 * How long the host lets loopin script a tab the user shared.
 *
 * - `"activeTab"` (Chrome): access is granted by a user gesture on the tab and revoked when the tab
 *   navigates cross-origin. The host reports revocation by omitting `TabInfo.url` on a completed
 *   load, and by scripting failures that `classifyError` maps to `ACTIVE_TAB_REQUIRED`. The agent
 *   then marks the tab paused, reports `tab:grant_revoked`, and answers cross-origin navigations
 *   with an `activeTabGrantRevoked` result until the user re-shares the tab.
 * - `"permanent"` (native browser): the host can always script its own tabs. Access is never
 *   revoked, so a cross-origin `browser_navigate` simply returns a fresh snapshot.
 */
export type TabAccessModel = "activeTab" | "permanent";

/**
 * Which tabs the agent may use.
 *
 * - `"chosen"` (Chrome): user-selected tabs and new tabs opened from those shares.
 * - `"everyTab"` (native browser): the browser exists to be shared with agents, so every tab is
 *   shared, from the moment it opens, for as long as the user is signed in. There is nothing to
 *   switch off: the popup offers no per-tab switch and the page overlay no Stop button.
 */
export type TabSharingModel = "chosen" | "everyTab";

// -----------------------------------------------------------------------------
// Storage
// -----------------------------------------------------------------------------

/** Persistent JSON key/value storage private to loopin (Chrome: `chrome.storage.local`). */
export interface KeyValueStorage {
  /** Values for the keys that exist; missing keys are absent from the result. */
  get(keys: readonly string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: readonly string[]): Promise<void>;
}

// -----------------------------------------------------------------------------
// Tabs
// -----------------------------------------------------------------------------

export type TabLoadStatus = "loading" | "complete";

export interface TabInfo {
  index?: number;
  tabId: number;
  windowId: number;
  /** Absent while the host withholds it, i.e. on `activeTab` hosts once access is revoked. */
  url?: string;
  title?: string;
  favIconUrl?: string;
  status: TabLoadStatus;
  active: boolean;
}

/** The properties of a tab that changed in one update (Chrome's `TabChangeInfo` subset). */
export interface TabChangeInfo {
  status?: TabLoadStatus;
  url?: string;
  title?: string;
  favIconUrl?: string;
}

export interface BrowserTabs {
  /**
   * Identifies the browser session that tab IDs belong to. Hosts reissue tab IDs from scratch in a
   * new session (Chrome after a browser restart, the Mac app on every launch), so this must change
   * whenever they may have; the agent forgets shared tabs recorded in an earlier session.
   */
  sessionId(): Promise<string>;
  /** Every open tab. On `activeTab` hosts, tabs without a live grant come without `url` and `title`. */
  list(): Promise<TabInfo[]>;
  /** The user's saved grants, as host patterns. Absent where the browser gives loopin every site. */
  grantedOrigins?(): Promise<string[]>;
  /** Removes saved grants, exactly as `grantedOrigins` lists them. Nothing here can add one. */
  removeGrantedOrigins?(patterns: readonly string[]): Promise<void>;
  /** Rejects when the tab no longer exists. */
  get(tabId: number): Promise<TabInfo>;
  /**
   * Opens a tab and switches the user to it, or with `background` leaves them where they are. The
   * browser must keep a background tab loaded while the user works elsewhere. Creation alone does
   * not share the tab.
   */
  create(url: string, options?: { background: boolean }): Promise<TabInfo>;
  /** Signal a request for the tab's current top-level site, if supported. */
  requestSiteAccess?(tabId: number): Promise<void>;
  /** Open the extension's permission UI only if this tab is still active. */
  showSiteAccessPopup?(tabId: number): Promise<void>;
  /** Withdraws that request. Resolves too if there is none any more; rejects if it may still be shown. */
  cancelSiteAccessRequest?(tabId: number): Promise<void>;
  /** Loads `url` in the tab. Resolves once the navigation has started, not when it completes. */
  navigate(tabId: number, url: string): Promise<void>;
  /** Closes the tab. Resolves once it is gone; rejects if it stays open. */
  close(tabId: number): Promise<void>;
  onUpdated(listener: (tabId: number, change: TabChangeInfo, tab: TabInfo) => void): Unsubscribe;
  onRemoved(listener: (tabId: number) => void): Unsubscribe;
  /** Fires when a window switches to a tab. Needed only by hosts with `showSiteAccessPopup`. */
  onActivated?(listener: (tabId: number) => void): Unsubscribe;
  /** Optional (Chrome): fires when a tab is replaced by another (e.g. Memory Saver discard or prerender). */
  onReplaced?(listener: (addedTabId: number, removedTabId: number) => void): Unsubscribe;
}

/** The tab each window shows, which is all that some hosts can capture. */
export interface CaptureStage {
  isShown(tabId: number): Promise<boolean>;
  /**
   * Switches the tab's window to it, without focusing the window. This interrupts the user, so the
   * agent calls it only when asked to, and before measuring anything a capture will show, since a
   * page's layout can change as it becomes visible. Resolves to a function that switches back,
   * unless the user has moved to another tab in the meantime. Must not switch once `signal` aborts.
   */
  show(tabId: number, signal?: AbortSignal): Promise<() => Promise<void>>;
}

// -----------------------------------------------------------------------------
// Page scripting
// -----------------------------------------------------------------------------

export interface FrameCallResult {
  frameId: number;
  result: unknown;
}

/**
 * Access to loopin's in-page runtime (`window.__loopin`, built as `page-runtime.js`) in a tab.
 * The agent sequences these calls (wait for load, ensure the runtime, invoke); a host only
 * performs each step. Every method rejects when the tab cannot be scripted, with an error the
 * host's `classifyError` understands.
 *
 * Hosts whose primitive is "evaluate a function body with named JSON args in the page" can build
 * this with `createEvaluatePageScripting`.
 */
export interface PageScripting {
  /**
   * Makes sure the tab's current top document holds a runtime of exactly `version` (see
   * `isPageRuntimeCurrent`), running the built `page-runtime.js` in its page world if not, along
   * with anything the host itself needs in each document (Chrome: its Stop listener).
   */
  ensureRuntime(tabId: number, version: number): Promise<void>;
  /**
   * Calls `window.__loopin[method](...args)` in the page world of `frameId` (default `0`, top frame)
   * and resolves with its JSON result, as `invokePageRuntime(method, args, whenMissing)` does.
   */
  callRuntime(
    tabId: number,
    method: string,
    args: unknown[],
    whenMissing: "error" | "skip",
    frameId?: number,
  ): Promise<unknown>;
  /**
   * Optional multi-frame support: ensures a current runtime in the top frame and every accessible
   * subframe of `tabId`, returning their frame IDs (with `0` for the top frame first).
   */
  ensureAllFrames?(tabId: number, version: number): Promise<number[]>;
  /**
   * Optional multi-frame support: calls `method` in every accessible frame that already holds a
   * runtime, skipping frames without one.
   */
  callAllFramesIfPresent?(tabId: number, method: string, args: unknown[]): Promise<FrameCallResult[]>;
}

// -----------------------------------------------------------------------------
// Toolbar indicator
// -----------------------------------------------------------------------------

/** What the toolbar button should show. `pulsePhase` alternates 0/1 while `dot.pulse` is set. */
export interface ToolbarIndicatorState extends ToolbarVisualState {
  pulsePhase: number;
}

export interface ToolbarIndicator {
  /**
   * Shows `state` for one tab, or browser-wide when `tabId` is null (tabs without their own state
   * fall back to it). `null` restores the default, idle look. Rejects if the tab is gone.
   */
  render(tabId: number | null, state: ToolbarIndicatorState | null): Promise<void>;
}

// -----------------------------------------------------------------------------
// Messaging
// -----------------------------------------------------------------------------

export type BrowsishWebAuthResult =
  | { ok: true; code: string }
  | { ok: false; reason: "not_signed_in" | "not_delegated" | "origin_mismatch" | "error" };

export interface AgentChannel {
  /** Routes every request from the popup UI to `handler` and delivers its response back. */
  onRequest(handler: (request: AgentRequest) => Promise<AgentResponse>): Unsubscribe;
  /**
   * Optional (Chrome extension): handles external web sign-in handoff requests from Browsish
   * (`chrome.runtime.onMessageExternal` via `externally_connectable`). `origin` is the
   * browser-verified top-level sender origin, never trusted from page message payloads.
   */
  onBrowsishAuthRequest?(
    handler: (origin: string) => Promise<BrowsishWebAuthResult>,
  ): Unsubscribe;
  /**
   * Fires when the user pressed Stop in the page overlay of `tabId`. Only `"chosen"` hosts have
   * one (see `pageRuntimeViteConfig`); `"everyTab"` hosts leave this out. The overlay dispatches
   * `STOP_EVENT_NAME` on the page's `window`; the host listens for it from a world page scripts
   * cannot reach (Chrome: an isolated-world listener its `ensureRuntime` installs) and reports the
   * tab here.
   */
  onStopRequested?(listener: (tabId: number) => void): Unsubscribe;
  /**
   * Fires when a host-level permission grant completes a staged Browsish handoff after the popup
   * closed (Chrome on macOS dismisses the popup while showing the native permission sheet).
   */
  onBrowsishHandoffReady?(listener: (tab: TabDescriptor, handoffId: string) => void): Unsubscribe;
  /**
   * Optional site grants resume paused/pending tabs and clear blocked iframe notices.
   */
  onHostPermissionsAdded?(listener: (origins: string[]) => void): Unsubscribe;
  /**
   * Optional host-permission revocation notice (Chrome: `chrome.permissions.onRemoved`) so shared
   * tabs that lost access are marked paused immediately instead of waiting for a failed command.
   */
  onHostPermissionsRemoved?(listener: (origins: string[]) => void): Unsubscribe;
  /**
   * Optional host wakeup signal (Chrome MV3: `onStartup`, `onInstalled`, and periodic `alarms`) so
   * the agent reconciles tabs and reconnects after browser startup, extension updates, or sleep.
   */
  onWake?(listener: () => void): Unsubscribe;
}

// -----------------------------------------------------------------------------
// Distribution
// -----------------------------------------------------------------------------

/**
 * How users get and update this host, for "update required" prompts when the backend's minimum
 * version ratchet refuses the agent (which reports `AGENT_VERSION` on every host).
 */
export interface HostDistribution {
  /** How loopin's messages name this host, e.g. "Chrome extension", "Mac app". */
  readonly productName: string;
  /** The same, in one word for "Please update the …", e.g. "extension", "app". */
  readonly shortProductName: string;
  /** Where the user gets a newer build, or null when there is no link to offer. */
  readonly updateUrl: string | null;
  /**
   * Whether the backend's own upgrade prompt (its message and link, written for the Chrome Web
   * Store extension) fits this host; otherwise the agent words one from the fields above.
   */
  readonly usesBackendUpgradePrompt: boolean;
}

// -----------------------------------------------------------------------------
// The platform
// -----------------------------------------------------------------------------

export type ScreenshotFormat = "png" | "jpeg";

export interface LocalRelayHost {
  /**
   * Ensures the local loopback relay is running and registers this browser's public PQ identity
   * with the local CLI (Mac Swift bridge or Chrome Native Messaging). Returns `null` when no
   * native local bridge is available (Chrome falls back to WebSocket + `#pair=...`).
   */
  ensureReady(request: LocalBridgeInitRequest): Promise<LocalBridgeInitResponse | null>;
}

export interface BrowserPlatform {
  /** Shown to the user and sent to the relay and CLIs, e.g. "Chrome", "Brave", "Loopin". */
  readonly browserName: string;
  readonly distribution: HostDistribution;
  readonly tabAccess: TabAccessModel;
  readonly tabSharing: TabSharingModel;
  readonly storage: KeyValueStorage;
  /** Survives worker suspension, cleared when the browser session ends. */
  readonly sessionStorage?: KeyValueStorage;
  readonly tabs: BrowserTabs;
  readonly scripting: PageScripting;
  /** Hosts with a sandbox keep the entire function source outside the shared tab. */
  evaluateSnapshot?(source: string, snapshot: EvaluationSnapshot, bridge: EvaluationBridge): Promise<EvaluationOutput>;
  readonly toolbar: ToolbarIndicator;
  readonly channel: AgentChannel;
  /** Optional native bridge (Loopin.app or Chrome Native Messaging) to auto-start and auto-pair the local relay. */
  readonly localRelay?: LocalRelayHost;
  /** On hosts that can only capture the tab a window shows (Chrome). Others leave it out. */
  readonly captureStage?: CaptureStage;
  /**
   * Captures the visible viewport of `tabId` as base64 (no `data:` prefix). Never switches tabs:
   * where the host has a `captureStage`, it rejects unless the tab is on it. The agent hides its
   * overlay first. `quality` (0–100) applies to JPEG only.
   */
  captureScreenshot(tabId: number, format: ScreenshotFormat, quality?: number, signal?: AbortSignal): Promise<string>;
  /**
   * Optional (Chrome extension): captures the tab's cookies, Web Storage, and IndexedDB in the
   * background once site permission is granted, so handoff survives popup dismissal.
   */
  captureTabSession?(tab: TabDescriptor): Promise<SessionHandoffPayload>;
  /**
   * Optional (Chrome extension): opens the dedicated Browsish handoff progress tab immediately so
   * the user sees live stages while capture and container startup run, then navigates that tab in
   * place to `openUrl` once ready.
   */
  openBrowsishHandoffTab?(
    handoffId: string,
    sourceTab?: TabDescriptor,
  ): Promise<{ tabId: number; windowId?: number } | null>;
  /**
   * Optional (Chrome extension): broadcasts live Browsish handoff progress updates to open
   * extension pages (the handoff tab and popup).
   */
  notifyBrowsishHandoffProgress?(progress: BrowsishHandoffProgress): void;
  /**
   * Optional (standalone desktop host): opens an authentication or external URL in the user's
   * system default browser (where their existing Bouncer cookies/passkeys live) instead of opening
   * a tab inside this browser.
   */
  openExternalUrl?(url: string): Promise<void> | void;
  /**
   * Optional (standalone desktop host): automatically begins device login on startup whenever the
   * browser is not yet signed in, using `openExternalUrl` so the user approves in their real browser.
   */
  readonly autoLoginOnStart?: boolean;
  /** Optional notification fired when a device login starts (e.g. so a CLI can print code & URL). */
  onDeviceLoginStarted?(pending: PendingDeviceLogin): void;
  /**
   * Set on hosts that sign the agent in with their own account (Browsish), through
   * `Agent.setHostSession`. The agent then has no sign-in, local mode, pairing or end-to-end
   * encryption of its own, and needs `sessionStorage` to keep the host's token off the disk.
   */
  readonly hostAccount?: true;
  /** Maps an error thrown by this platform's tab, scripting or capture calls to a command error. */
  classifyError(err: unknown): CommandError;
  /** Whether `err` came from a document being replaced mid-call, so a retry after load may work. */
  isTransientNavigationError(err: unknown): boolean;
}
