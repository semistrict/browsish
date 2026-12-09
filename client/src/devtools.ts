// On-demand local Chrome DevTools UI docked beside or below the remote page
// (or popped out into its own window), connected directly to the inspected
// remote Chromium tab's isolated CDP WebSocket (`/api/tabs/<id>/devtools`).
//
// Zero DevTools assets are requested or parsed until the user invokes DevTools;
// closing DevTools removes the iframe and tears down the CDP WebSocket.

export type DevToolsDock = "right" | "bottom";
export type DevToolsPanel = "elements" | "console" | "network" | "sources";
export type DevToolsStatus = "idle" | "connecting" | "open" | "closed";

export interface DevToolsUrlOptions {
  /** Base URL of the current Browsish page (e.g. `window.location.href`). */
  pageHref: string;
  /** Inspected Browsish tab id (`0` falls back to `/api/devtools`). */
  tabId: number;
  /** Optional cache-busting revision from `/api/capabilities`. */
  rev?: string | null;
  /** Initial DevTools panel (e.g. `elements`, `console`). */
  panel?: DevToolsPanel;
  /** Optional page CSS coordinates for right-click "Inspect". */
  inspect?: { x: number; y: number };
  /** True when hosted inside the native macOS Browsish desktop WKWebView. */
  nativeDesktop?: boolean;
  /** True when opened in a standalone pop-out window instead of docked iframe. */
  popout?: boolean;
}

/**
 * Builds the same-origin `devtools_app.html` URL pointing DevTools' `ws`/`wss`
 * transport at the inspected tab's isolated `/api/tabs/<id>/devtools` endpoint.
 */
export function buildDevToolsUrl(opts: DevToolsUrlOptions): string {
  const pageUrl = new URL(opts.pageHref);
  const wsSchemeKey = pageUrl.protocol === "https:" ? "wss" : "ws";
  const dirPath = pageUrl.pathname.endsWith("/")
    ? pageUrl.pathname
    : `${pageUrl.pathname.slice(0, pageUrl.pathname.lastIndexOf("/") + 1)}`;

  const wsPath =
    opts.tabId > 0
      ? `${dirPath}api/tabs/${opts.tabId}/devtools`
      : `${dirPath}api/devtools`;
  const token = pageUrl.searchParams.get("token");
  const wsTarget = token
    ? `${pageUrl.host}${wsPath}?token=${encodeURIComponent(token)}`
    : `${pageUrl.host}${wsPath}`;

  const devtoolsUrl = new URL(`${dirPath}devtools/devtools_app.html`, pageUrl.origin);
  devtoolsUrl.searchParams.set(wsSchemeKey, wsTarget);
  if (opts.tabId > 0) {
    devtoolsUrl.searchParams.set("browsishTab", String(opts.tabId));
  }
  if (opts.rev) {
    devtoolsUrl.searchParams.set("v", opts.rev);
  }
  if (opts.panel) {
    devtoolsUrl.searchParams.set("panel", opts.panel);
  }
  if (opts.inspect) {
    devtoolsUrl.searchParams.set("inspectX", String(Math.round(opts.inspect.x)));
    devtoolsUrl.searchParams.set("inspectY", String(Math.round(opts.inspect.y)));
  }
  if (opts.nativeDesktop && !opts.popout) {
    devtoolsUrl.searchParams.set("browsishNative", "1");
  }
  return devtoolsUrl.toString();
}

export interface DevToolsHost {
  stageEl: HTMLElement;
  paneEl: HTMLElement;
  bodyEl: HTMLElement;
  splitterEl: HTMLElement;
  titleEl: HTMLElement;
  statusDotEl: HTMLElement;
  dockBtnEl: HTMLButtonElement;
  popoutBtnEl: HTMLButtonElement;
  reloadBtnEl: HTMLButtonElement;
  closeBtnEl: HTMLButtonElement;
  canOpen: () => boolean;
  isNativeDesktop: () => boolean;
  onLayoutChanged: () => void;
  onOpenTab: (url: string) => void;
  onCopyText: (text: string) => void;
  onFocusPage: () => void;
}

const STORAGE_DOCK_KEY = "browsish.devtools.dock";
const STORAGE_WIDTH_KEY = "browsish.devtools.width";
const STORAGE_HEIGHT_KEY = "browsish.devtools.height";
const MIN_RIGHT_PX = 280;
const MIN_BOTTOM_PX = 180;
const DEFAULT_RIGHT_PX = 480;
const DEFAULT_BOTTOM_PX = 340;
const WIDE_STAGE_BREAKPOINT = 1040;

function readStoredNumber(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

function readStoredDock(stageWidth: number): DevToolsDock {
  try {
    const raw = window.localStorage.getItem(STORAGE_DOCK_KEY);
    if (raw === "right" || raw === "bottom") return raw;
  } catch {
    // ignore
  }
  return stageWidth >= WIDE_STAGE_BREAKPOINT ? "right" : "bottom";
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore
  }
}

export class DevToolsController {
  private readonly host: DevToolsHost;
  private openState = false;
  private dock: DevToolsDock;
  private widthPx: number;
  private heightPx: number;
  private activeTabId = 0;
  private activeTabTitle = "";
  private mountedTabId = 0;
  private available: boolean | null = null;
  private rev: string | null = null;
  private iframe: HTMLIFrameElement | null = null;
  private dragging = false;

  constructor(host: DevToolsHost) {
    this.host = host;
    this.dock = readStoredDock(host.stageEl.clientWidth || window.innerWidth);
    this.widthPx = readStoredNumber(STORAGE_WIDTH_KEY, DEFAULT_RIGHT_PX);
    this.heightPx = readStoredNumber(STORAGE_HEIGHT_KEY, DEFAULT_BOTTOM_PX);
    this.applyDockAttributes();
    this.bindControls();
    this.bindSplitter();
    window.addEventListener("message", this.onWindowMessage);
  }

  setCapabilities(available: boolean, rev: string | null): void {
    this.available = available;
    this.rev = rev;
  }

  canOpen(): boolean {
    return this.host.canOpen();
  }

  isOpen(): boolean {
    return this.openState;
  }

  setActiveTab(tabId: number, title: string): void {
    const prevTabId = this.activeTabId;
    this.activeTabId = tabId;
    this.activeTabTitle = title;
    if (!this.openState) return;
    this.updateHeader();
    if (tabId > 0 && tabId !== prevTabId && tabId !== this.mountedTabId) {
      this.mountIframe({});
    }
  }

  open(opts: { panel?: DevToolsPanel; inspect?: { x: number; y: number } } = {}): void {
    if (!this.canOpen()) return;
    const wasOpen = this.openState;
    this.openState = true;
    this.applyDockAttributes();
    this.host.paneEl.hidden = false;
    this.host.splitterEl.hidden = false;
    this.host.paneEl.classList.add("open");
    this.updateHeader();

    if (
      wasOpen &&
      this.iframe &&
      this.mountedTabId === this.activeTabId &&
      opts.inspect &&
      !opts.panel
    ) {
      this.postInspectAt(opts.inspect.x, opts.inspect.y);
      this.host.onLayoutChanged();
      return;
    }

    if (!wasOpen || !this.iframe || this.mountedTabId !== this.activeTabId || opts.panel) {
      this.mountIframe(opts);
    } else if (opts.inspect) {
      this.postInspectAt(opts.inspect.x, opts.inspect.y);
    }

    this.host.onLayoutChanged();
  }

  inspectAt(x: number, y: number): void {
    if (!this.canOpen()) return;
    if (this.openState && this.iframe && this.mountedTabId === this.activeTabId) {
      this.postInspectAt(x, y);
      return;
    }
    this.open({ panel: "elements", inspect: { x, y } });
  }

  toggle(panel?: DevToolsPanel): void {
    if (this.openState && !panel) {
      this.close();
    } else {
      this.open(panel ? { panel } : {});
    }
  }

  close(): void {
    if (!this.openState) return;
    this.openState = false;
    this.unmountIframe();
    this.host.paneEl.classList.remove("open");
    this.host.paneEl.hidden = true;
    this.host.splitterEl.hidden = true;
    this.setStatus("idle");
    this.host.onLayoutChanged();
    this.host.onFocusPage();
  }

  popOut(): void {
    if (!this.canOpen()) return;
    const url = buildDevToolsUrl({
      pageHref: window.location.href,
      tabId: this.activeTabId,
      rev: this.rev,
      nativeDesktop: this.host.isNativeDesktop(),
      popout: true,
    });
    const win = window.open(
      url,
      `browsish-devtools-${this.activeTabId || "active"}`,
      "popup,width=1080,height=740,resizable=yes",
    );
    if (win) {
      this.close();
    }
  }

  private setDock(next: DevToolsDock): void {
    if (this.dock === next) return;
    this.dock = next;
    writeStorage(STORAGE_DOCK_KEY, next);
    this.applyDockAttributes();
    if (this.openState) {
      this.host.onLayoutChanged();
    }
  }

  private applyDockAttributes(): void {
    this.host.stageEl.dataset.devtoolsDock = this.dock;
    const clampedW = this.clampSize("right", this.widthPx);
    const clampedH = this.clampSize("bottom", this.heightPx);
    if (this.dock === "right") {
      this.host.paneEl.style.width = `${clampedW}px`;
      this.host.paneEl.style.height = "";
      this.host.dockBtnEl.title = "Dock DevTools to bottom";
      this.host.dockBtnEl.setAttribute("aria-label", "Dock DevTools to bottom");
      this.host.dockBtnEl.dataset.nextDock = "bottom";
    } else {
      this.host.paneEl.style.height = `${clampedH}px`;
      this.host.paneEl.style.width = "";
      this.host.dockBtnEl.title = "Dock DevTools to right";
      this.host.dockBtnEl.setAttribute("aria-label", "Dock DevTools to right");
      this.host.dockBtnEl.dataset.nextDock = "right";
    }
  }

  private clampSize(side: DevToolsDock, raw: number): number {
    const rect = this.host.stageEl.getBoundingClientRect();
    if (side === "right") {
      const avail = rect.width > 0 ? rect.width : window.innerWidth;
      const max = Math.max(MIN_RIGHT_PX, Math.floor(avail * 0.75));
      return Math.round(Math.max(MIN_RIGHT_PX, Math.min(raw, max)));
    }
    const avail = rect.height > 0 ? rect.height : window.innerHeight;
    const max = Math.max(MIN_BOTTOM_PX, Math.floor(avail * 0.75));
    return Math.round(Math.max(MIN_BOTTOM_PX, Math.min(raw, max)));
  }

  private setStatus(next: DevToolsStatus): void {
    this.host.statusDotEl.dataset.status = next;
    const labels: Record<DevToolsStatus, string> = {
      idle: "DevTools idle",
      connecting: "Connecting to remote Chromium…",
      open: "Connected to remote Chromium",
      closed: "DevTools disconnected",
    };
    this.host.statusDotEl.title = labels[next];
  }

  private updateHeader(): void {
    const suffix = this.activeTabTitle ? ` · ${this.activeTabTitle}` : "";
    this.host.titleEl.textContent = `DevTools${suffix}`;
  }

  private mountIframe(opts: { panel?: DevToolsPanel; inspect?: { x: number; y: number } }): void {
    this.unmountIframe();

    if (this.available === false) {
      const msg = document.createElement("div");
      msg.className = "devtools-unavailable";
      msg.textContent =
        "Chrome DevTools frontend assets are not installed on this Browsish server.";
      this.host.bodyEl.replaceChildren(msg);
      this.setStatus("closed");
      return;
    }

    const url = buildDevToolsUrl({
      pageHref: window.location.href,
      tabId: this.activeTabId,
      rev: this.rev,
      panel: opts.panel,
      inspect: opts.inspect,
      nativeDesktop: this.host.isNativeDesktop(),
    });
    const iframe = document.createElement("iframe");
    iframe.className = "devtools-iframe";
    iframe.title = "Remote Chrome DevTools";
    iframe.allow = "clipboard-read; clipboard-write";
    iframe.src = url;
    this.iframe = iframe;
    this.mountedTabId = this.activeTabId;
    this.setStatus("connecting");
    this.host.bodyEl.replaceChildren(iframe);
  }

  private unmountIframe(): void {
    if (this.iframe) {
      this.iframe.src = "about:blank";
      this.iframe.remove();
      this.iframe = null;
    }
    this.mountedTabId = 0;
    this.host.bodyEl.replaceChildren();
  }

  private postInspectAt(x: number, y: number): void {
    try {
      this.iframe?.contentWindow?.postMessage(
        { type: "browsish.devtools.inspectAt", x, y },
        window.location.origin,
      );
    } catch {
      // ignore
    }
  }

  private bindControls(): void {
    this.host.dockBtnEl.addEventListener("click", () => {
      this.setDock(this.dock === "right" ? "bottom" : "right");
    });
    this.host.popoutBtnEl.addEventListener("click", () => {
      this.popOut();
    });
    this.host.reloadBtnEl.addEventListener("click", () => {
      if (this.openState) this.mountIframe({});
    });
    this.host.closeBtnEl.addEventListener("click", () => {
      this.close();
    });
  }

  private bindSplitter(): void {
    const splitter = this.host.splitterEl;
    let startCoord = 0;
    let startSize = 0;
    let rafId = 0;

    const finishDrag = () => {
      if (!this.dragging) return;
      this.dragging = false;
      document.body.classList.remove("devtools-resizing");
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (this.dock === "right") {
        writeStorage(STORAGE_WIDTH_KEY, String(this.widthPx));
      } else {
        writeStorage(STORAGE_HEIGHT_KEY, String(this.heightPx));
      }
      this.host.onLayoutChanged();
    };

    splitter.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !this.openState) return;
      e.preventDefault();
      this.dragging = true;
      document.body.classList.add("devtools-resizing");
      try {
        splitter.setPointerCapture(e.pointerId);
      } catch {
        // synthetic pointer event
      }
      if (this.dock === "right") {
        startCoord = e.clientX;
        startSize = this.host.paneEl.getBoundingClientRect().width || this.widthPx;
      } else {
        startCoord = e.clientY;
        startSize = this.host.paneEl.getBoundingClientRect().height || this.heightPx;
      }
    });

    splitter.addEventListener("pointermove", (e) => {
      if (!this.dragging) return;
      if (this.dock === "right") {
        const delta = startCoord - e.clientX;
        this.widthPx = this.clampSize("right", startSize + delta);
        this.host.paneEl.style.width = `${this.widthPx}px`;
      } else {
        const delta = startCoord - e.clientY;
        this.heightPx = this.clampSize("bottom", startSize + delta);
        this.host.paneEl.style.height = `${this.heightPx}px`;
      }
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          this.host.onLayoutChanged();
        });
      }
    });

    splitter.addEventListener("pointerup", finishDrag);
    splitter.addEventListener("pointercancel", finishDrag);
    splitter.addEventListener("lostpointercapture", finishDrag);
  }

  private readonly onWindowMessage = (ev: MessageEvent): void => {
    if (ev.origin !== window.location.origin) return;
    if (!this.iframe || ev.source !== this.iframe.contentWindow) return;
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "browsish.devtools.status":
        if (msg.status === "connecting" || msg.status === "open" || msg.status === "closed") {
          this.setStatus(msg.status);
        }
        break;
      case "browsish.devtools.openTab":
        if (typeof msg.url === "string" && msg.url) {
          this.host.onOpenTab(msg.url);
        }
        break;
      case "browsish.devtools.close":
        this.close();
        break;
      case "browsish.devtools.toggle":
        this.toggle();
        break;
      case "browsish.devtools.copyText":
        if (typeof msg.text === "string" && msg.text) {
          this.host.onCopyText(msg.text);
        }
        break;
      default:
        break;
    }
  };
}
