/**
 * The loopin macOS browser's native bridge, as seen from its internal pages
 * (the hidden agent page `agent.html` and the popover page `popup.html`).
 *
 * This file is the single source of truth for the contract on the TypeScript
 * side and must stay in sync with the Swift implementation in
 * `apps/mac/Sources/LoopinBrowserCore/Bridge/` (request decoding, events) and
 * `apps/mac/Sources/LoopinBrowser/` (execution). It has no dependencies.
 *
 * JS → Swift: `call(method, params)` posts `{ method, params }` to
 * `window.webkit.messageHandlers.loopinHost` and resolves with the reply, or
 * rejects with an `Error` whose message is the native error text.
 *
 * Swift → JS: the app calls `window.__loopinHost.emit(event, payload)`, which
 * `on(event, listener)` installs. Events emitted before the first `on` call
 * (or before this module loads) are dropped.
 */

/** JSON-serializable data, as it crosses the bridge. */
export type JSONValue = null | boolean | number | string | JSONValue[] | { [key: string]: JSONValue };

/** A browsing tab. `tabId` is unique within one run of the app (see `tabs.sessionId`). */
export interface TabInfo {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  favIconUrl?: string;
  status: "loading" | "complete";
  /** Whether this is its window's selected tab. */
  active: boolean;
}

/**
 * The loopin toolbar button's look: the agent core's `ToolbarIndicatorState`
 * with the dot flattened to its color. A tab that has its own state is shown
 * as shared in the tab sidebar.
 */
export interface IndicatorState {
  agent?: string;
  /** CSS hex color of the activity dot on the icon, or null for none. */
  dot: string | null;
  badgeText: string;
  /** CSS hex color (`#rgb`, `#rrggbb`, `#rrggbbaa`). */
  badgeColor: string;
  /** Tooltip. */
  title: string;
  /** Alternate 0/1 to animate a pulsing dot; odd values draw it expanded. */
  pulsePhase: number;
}

/** What `tabs.updated` reports as changed; only changed fields are present. */
export interface TabChangeInfo {
  status?: "loading" | "complete";
  url?: string;
  title?: string;
  favIconUrl?: string;
}

/** Methods, their params and their results. */
export interface HostMethods {
  /** Values for the keys that exist; missing keys are omitted. */
  "storage.get": { params: { keys: string[] }; result: { [key: string]: JSONValue } };
  /** Durable (file mode 0600). Emits `storage.changed` for keys whose value changed. */
  "storage.set": { params: { items: { [key: string]: JSONValue } }; result: null };
  /** Emits `storage.changed` for keys that existed. */
  "storage.remove": { params: { keys: string[] }; result: null };

  /** Names this run of the app; tab ids start over on every launch. */
  "tabs.sessionId": { params: Record<string, never>; result: string };
  /** All tabs, window by window, in tab-strip order. */
  "tabs.list": { params: Record<string, never>; result: TabInfo[] };
  /** Rejects with "No tab with id N" for an unknown tab. */
  "tabs.get": { params: { tabId: number }; result: TabInfo };
  /** The selected tab of the focused window. */
  "tabs.active": { params: Record<string, never>; result: TabInfo | null };
  /** Opens a tab in the focused window; `active` defaults to true. Only http(s) and about:blank URLs. */
  "tabs.create": { params: { url: string; active?: boolean }; result: TabInfo };
  /** Only http(s) and about:blank URLs. */
  "tabs.navigate": { params: { tabId: number; url: string }; result: null };
  /** Selects the tab and brings its window to the front (the popup's "show this tab"). */
  "tabs.activate": { params: { tabId: number }; result: null };
  /** Known frame IDs for `tabId`, always starting with `0` for the main frame. */
  "tabs.frames": { params: { tabId: number }; result: number[] };
  /**
   * Runs `body` as the body of an async function in the page world of `frameId`
   * (default `0`, the tab's main frame), with each `args` entry bound as a local
   * variable, and resolves with its JSON return value (promises are awaited). Rejects with:
   * "No tab with id N"; "Tab N was closed before the JavaScript call finished";
   * "Navigation interrupted the JavaScript call in tab N"; "The frame targeted
   * in tab N no longer exists"; "JavaScript exception in tab N: <message>";
   * "The result in tab N is not JSON-serializable"; or "The page in tab N
   * crashed or was closed during the JavaScript call".
   */
  "tabs.evaluate": {
    params: { tabId: number; body: string; args: { [name: string]: JSONValue }; frameId?: number };
    result: JSONValue;
  };
  /** Base64 (no data: prefix) of the visible viewport; works for background tabs without selecting them. */
  "tabs.screenshot": {
    params: { tabId: number; format: "png" | "jpeg"; quality?: number };
    result: { base64: string };
  };

  /** `tabId: null` sets the global/default state; `state: null` clears. A tab's own state wins over the global one. */
  "indicator.set": { params: { tabId: number | null; state: IndicatorState | null }; result: null };

  /** Popup page only: awaits `window.__loopinCore.handleRequest(request)` in the agent page. */
  "core.request": { params: { request: JSONValue }; result: JSONValue };
  /** Popup page only: replaces the system clipboard's contents with `text`. */
  "clipboard.writeText": { params: { text: string }; result: null };
  /** Closes the popover. */
  "popup.close": { params: Record<string, never>; result: null };
}

export type HostMethod = keyof HostMethods;
export type HostParams<M extends HostMethod> = HostMethods[M]["params"];
export type HostResult<M extends HostMethod> = HostMethods[M]["result"];

/** Events the app emits to both internal pages. */
export interface HostEvents {
  /** `status: "loading"` when a main-frame navigation starts, `"complete"` when it finishes or fails. */
  "tabs.updated": { tabId: number; changeInfo: TabChangeInfo; tab: TabInfo };
  "tabs.removed": { tabId: number };
  /** The tab became its window's selected tab. */
  "tabs.activated": { tabId: number };
  "storage.changed": { keys: string[] };
}

export type HostEvent = keyof HostEvents;

/** What the agent page exposes as `window.__loopinCore`, for `core.request`. */
export interface LoopinCore {
  handleRequest(request: JSONValue): Promise<JSONValue> | JSONValue;
}

/**
 * For the app's `--self-check <report.json>` launch mode: the app awaits this
 * in the agent page and in the popup page and writes the results into the
 * report. A result's `artifacts` ({name: base64}) are saved as files next to
 * the report.
 */
export type SelfCheck = (options: { [key: string]: JSONValue }) => Promise<JSONValue>;

/** Calls a native method; rejects with the native error message. */
export type HostCall = <M extends HostMethod>(
  method: M,
  ...[params]: HostParams<M> extends Record<string, never> ? [params?: HostParams<M>] : [params: HostParams<M>]
) => Promise<HostResult<M>>;

/** Subscribes to a native event; returns the unsubscribe function. */
export type HostOn = <E extends HostEvent>(event: E, listener: (payload: HostEvents[E]) => void) => () => void;

/** The bridge as a value, so adapters can be handed a fake one in tests. */
export interface HostBridge {
  call: HostCall;
  on: HostOn;
}

interface HostEventReceiver {
  emit(event: string, payload: unknown): void;
}

interface WebKitReplyHandler {
  postMessage(message: { method: string; params: unknown }): Promise<unknown>;
}

declare global {
  interface Window {
    webkit?: { messageHandlers?: { loopinHost?: WebKitReplyHandler } };
    __loopinHost?: HostEventReceiver;
    __loopinCore?: LoopinCore;
    __loopinSelfCheck?: SelfCheck;
  }
}

export const call: HostCall = async (method, ...[params]) => {
  const handler = window.webkit?.messageHandlers?.loopinHost;
  if (!handler) throw new Error("The loopin host bridge is not available in this page");
  try {
    return (await handler.postMessage({ method, params: params ?? {} })) as never;
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
};

type AnyListener = (payload: unknown) => void;

const listeners = new Map<HostEvent, Set<AnyListener>>();

function installReceiver(): void {
  if (window.__loopinHost) return;
  window.__loopinHost = {
    emit(event, payload) {
      const set = listeners.get(event as HostEvent);
      if (!set) return;
      for (const listener of [...set]) {
        try {
          listener(payload);
        } catch (error) {
          console.error(`loopin host: ${event} listener failed`, error);
        }
      }
    },
  };
}

export const on: HostOn = (event, listener) => {
  installReceiver();
  let set = listeners.get(event);
  if (!set) {
    set = new Set();
    listeners.set(event, set);
  }
  set.add(listener as AnyListener);
  return () => {
    set.delete(listener as AnyListener);
  };
};

/** The bridge of this page. */
export const hostBridge: HostBridge = { call, on };
