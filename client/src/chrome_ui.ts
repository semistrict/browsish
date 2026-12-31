import type { TabInfo } from "./bvs/types";
import { type ExtensionCommand, findShortcut } from "./extension_shortcuts";
import { LOOPIN_EXTENSION_ID, LoopinPanel } from "./loopin_panel";
import type { RemoteView, RemoteViewEvent } from "./remote_view";
import { ExtensionSurfaces, type SurfaceChoice } from "./surfaces";
import { createTabIconElement } from "./tab_sidebar";
import { WS_CLOSE_ASLEEP } from "./transport/ws";
import { WakeOverlay } from "./wake_overlay";
import { zipPickedFolder } from "./zip";

export interface PromptRecord {
  id: string;
  kind: string;
  tab_id: number | null;
  origin: string;
  title: string;
  message: string;
  dialog_type: string | null;
  default_prompt: string | null;
  permissions: string[];
  actions: string[];
  details: Record<string, unknown>;
  state: string;
  decided_by: string | null;
  created_at_ms: number;
  resolved_at_ms: number | null;
}

export interface NotificationRecord {
  id: string;
  origin: string;
  title: string;
  body: string;
  icon_url: string | null;
  state: string;
  read: boolean;
  created_at_ms: number;
  closed_at_ms: number | null;
}

export interface ExtensionActionState {
  title: string;
  badge_text: string;
  badge_background_color: string;
  badge_text_color: string;
  enabled: boolean;
  popup_url?: string;
  icon_data_url?: string;
  pinned?: boolean;
}

/** Bitwarden in the Chrome Web Store. */
const BITWARDEN_ID = "nngceckbapebfimnlniiiahkandclblb";

export interface ExtensionRecord {
  id: string;
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  location: string;
  path?: string;
  is_component?: boolean;
  /** A password manager, which agents cannot see into. */
  vault?: boolean;
  icon_data_url?: string;
  options_url?: string;
  install_warnings?: string[];
  action?: ExtensionActionState;
  commands?: ExtensionCommand[];
  service_worker?: { script: string; running: boolean };
}

export interface ExtensionLogEntry {
  seq: number;
  extension_id: string;
  source: string;
  level: string;
  message: string;
  url: string;
  line: number;
  created_at_ms: number;
}

export interface PermissionEntry {
  origin: string;
  permission: string;
  setting: string;
}

export interface ShareDestinationPrompt {
  id: string;
  group_id: number;
  tab_id: number;
  site: string;
  url: string;
  guest_count: number;
}

export interface SharedTabGroupSummary {
  id: number;
  tab_ids: number[];
  allowed_sites: string[] | null;
  declined_sites: string[];
  viewers: number;
  writers: number;
  locked_viewers: number;
  locked_writers: number;
  pending_prompt: ShareDestinationPrompt | null;
}

export interface ChromeUiCallbacks {
  getActiveTabId: () => number;
  /** Page tabs shown in the tab strip. */
  getTabs: () => TabInfo[];
  getCurrentUrl: () => string;
  getPendingAddress?: () => string | undefined;
  getCurrentTitle: () => string;
  navigate: (url: string) => void;
  navAction: (action: 0 | 1 | 2) => void;
  tabCreate: (url?: string) => void;
  tabSelect: (tabId: number) => void;
  tabClose: (tabId: number) => void;
  focusUrlBar: () => void;
  toggleHud: () => void;
  /** Opens "Report a problem". */
  reportProblem: () => void;
  getViewport: () => { w: number; h: number; dpr: number };
  applyLocalResize: () => { w: number; h: number; dpr: number };
  /** Optional callback fired when shared tab group membership or prompts change. */
  onTabGroupsChange?: (groups: SharedTabGroupSummary[]) => void;
  /** Connects `canvas` to an extension popup or side panel. */
  createSurfaceView: (
    canvas: HTMLCanvasElement,
    choice: SurfaceChoice,
    onEvent: (event: RemoteViewEvent) => void,
  ) => Promise<RemoteView>;
  focusPage: () => void;
  toggleDevTools?: () => void;
  onDevToolsCapabilities?: (available: boolean, rev: string | null) => void;
  openFind?: () => void;
  togglePeople?: () => void;
  toggleMarkup?: () => void;
  toggleChat?: () => void;
}

function getBasePath(): string {
  const p = location.pathname;
  if (p.endsWith(".html")) return p.slice(0, p.lastIndexOf("/") + 1);
  return p.endsWith("/") ? p : `${p}/`;
}

function apiPath(path: string): string {
  // Uses root-relative /api/... which Cloudflare's injected shim rewrites to /i/<jwt>/api/...
  // and works directly against local browsish-server too.
  return path.startsWith("/") ? path : `/${path}`;
}

function wsEventsUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${getBasePath()}api/events`;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

function formatTimeAgo(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

function displayHost(rawUrl: string): string {
  if (!rawUrl) return "browsish";
  if (rawUrl.startsWith("data:") || rawUrl.startsWith("about:")) {
    return "This page";
  }
  if (rawUrl.startsWith("chrome://") || rawUrl.startsWith("browsish://")) {
    return rawUrl;
  }
  try {
    const u = new URL(rawUrl);
    return u.host || (rawUrl.length > 48 ? `${rawUrl.slice(0, 48)}…` : rawUrl);
  } catch {
    return rawUrl.length > 48 ? `${rawUrl.slice(0, 48)}…` : rawUrl;
  }
}

/** This device's color scheme and IANA timezone, as `/api/environment` takes them. */
function localEnvironment(): { color_scheme: "dark" | "light"; timezone?: string } {
  const dark =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  let timezone: string | undefined;
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    timezone = undefined;
  }
  return { color_scheme: dark ? "dark" : "light", timezone };
}

export class ChromeUiController {
  private cb: ChromeUiCallbacks;
  private isReadOnly = false;
  /** A tab link's page (the injected snippet marks it): it shows one tab, nothing browser-wide. */
  private isTabLink = false;
  private fullChrome = false;
  private mobileMode = false;
  /** True once this client owns the remote browser's color scheme and timezone. */
  private ownsEnvironment = false;
  private environmentListenersBound = false;
  private wasConnected = false;
  private eventsWs: WebSocket | null = null;
  private eventsReconnectTimer: number | null = null;
  private paused = false;
  private pendingPrompts: PromptRecord[] = [];
  private tabGroups: SharedTabGroupSummary[] = [];
  private notifications: NotificationRecord[] = [];
  private unreadCount = 0;
  private updateAvailable = false;
  private extensions: ExtensionRecord[] = [];
  private permissions: PermissionEntry[] = [];
  private drawerTab: "inbox" | "extensions" | "permissions" | "browser" = "inbox";
  private drawerOpen = false;
  private tabSheetOpen = false;
  private toastTimer: number | null = null;
  private pushSupported = false;
  private pushSubscribed = false;
  private readonly surfaces: ExtensionSurfaces;
  private readonly loopin: LoopinPanel;
  private extensionLogs = new Map<string, ExtensionLogEntry[]>();
  private openLogPanels = new Set<string>();
  private refreshExtensionsTimer: number | null = null;

  // DOM elements
  private promptBar: HTMLElement | null;
  private jsDialogBackdrop: HTMLElement | null;
  private notifToast: HTMLElement | null;
  private extStrip: HTMLElement | null;
  private btnInbox: HTMLButtonElement | null;
  private inboxBadge: HTMLElement | null;
  private btnExtensions: HTMLButtonElement | null;
  private btnMenu: HTMLButtonElement | null;
  private menuDot: HTMLElement | null;
  private mobileMenuBtn: HTMLButtonElement | null;
  private drawerBackdrop: HTMLElement | null;
  private drawerBody: HTMLElement | null;
  private tabSheetBackdrop: HTMLElement | null;
  private tabSheetGrid: HTMLElement | null;
  private mobileBar: HTMLElement | null;
  private mobileUrlLabel: HTMLElement | null;
  private mobileUrlForm: HTMLFormElement | null;
  private mobileUrlInput: HTMLInputElement | null;
  private mobileUrlClear: HTMLButtonElement | null;
  private mobileTabCount: HTMLElement | null;
  private mobileInboxDot: HTMLElement | null;
  private mobileBackBtn: HTMLButtonElement | null;
  private mobileFwdBtn: HTMLButtonElement | null;
  private readonly wakeOverlay: WakeOverlay;

  constructor(cb: ChromeUiCallbacks, bareMode: boolean) {
    this.cb = cb;
    this.readLinkClasses();

    this.promptBar = document.getElementById("prompt-bar");
    this.jsDialogBackdrop = document.getElementById("js-dialog-backdrop");
    this.notifToast = document.getElementById("notif-toast");
    this.extStrip = document.getElementById("ext-strip");
    this.btnInbox = document.getElementById("btn-inbox") as HTMLButtonElement | null;
    this.inboxBadge = document.getElementById("inbox-badge");
    this.btnExtensions = document.getElementById("btn-extensions") as HTMLButtonElement | null;
    this.btnMenu = document.getElementById("btn-menu") as HTMLButtonElement | null;
    this.menuDot = document.getElementById("menu-dot");
    this.mobileMenuBtn = document.getElementById("m-btn-menu") as HTMLButtonElement | null;
    this.drawerBackdrop = document.getElementById("browsish-drawer-backdrop");
    this.drawerBody = document.getElementById("browsish-drawer-body");
    this.tabSheetBackdrop = document.getElementById("tab-sheet-backdrop");
    this.tabSheetGrid = document.getElementById("tab-sheet-grid");
    this.mobileBar = document.getElementById("mobile-bar");
    this.mobileUrlLabel = document.getElementById("mobile-url-label");
    this.mobileUrlForm = document.getElementById("m-url-form") as HTMLFormElement | null;
    this.mobileUrlInput = document.getElementById("m-url-input") as HTMLInputElement | null;
    this.mobileUrlClear = document.getElementById("m-url-clear") as HTMLButtonElement | null;
    this.mobileTabCount = document.getElementById("mobile-tab-count");
    this.mobileInboxDot = document.getElementById("mobile-inbox-dot");
    this.mobileBackBtn = document.getElementById("m-btn-back") as HTMLButtonElement | null;
    this.mobileFwdBtn = document.getElementById("m-btn-fwd") as HTMLButtonElement | null;
    this.wakeOverlay = new WakeOverlay(document.getElementById("wake-overlay"));
    this.surfaces = this.createSurfaces();
    this.loopin = this.createLoopinPanel();

    if (bareMode) return;

    this.bindUiHandlers();
    this.setupVisualViewport();
    this.setupServiceWorkerAndPush();
    void this.initBackendState();
  }

  private bindUiHandlers(): void {
    const chromeMenu = document.getElementById("browsish-chrome-menu");
    const chromeMenuBackdrop = document.getElementById("browsish-chrome-menu-backdrop");
    const syncMenuTriggers = (open: boolean) => {
      const expanded = open ? "true" : "false";
      this.btnMenu?.classList.toggle("open", open);
      this.btnMenu?.setAttribute("aria-expanded", expanded);
      this.mobileMenuBtn?.classList.toggle("open", open);
      this.mobileMenuBtn?.setAttribute("aria-expanded", expanded);
    };
    const closeChromeMenu = () => {
      if (!chromeMenu) return;
      chromeMenu.classList.remove("open");
      chromeMenuBackdrop?.classList.remove("open");
      syncMenuTriggers(false);
    };
    const toggleChromeMenu = (anchor: "desktop" | "mobile") => {
      if (!chromeMenu) {
        this.openDrawer("browser");
        return;
      }
      const willOpen = !chromeMenu.classList.contains("open");
      if (willOpen) {
        if (anchor === "desktop" && this.btnMenu) {
          const rect = this.btnMenu.getBoundingClientRect();
          chromeMenu.style.top = `${Math.round(rect.bottom + 6)}px`;
          chromeMenu.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
        } else {
          chromeMenu.style.top = "";
          chromeMenu.style.right = "";
        }
      }
      chromeMenu.classList.toggle("open", willOpen);
      chromeMenuBackdrop?.classList.toggle("open", willOpen);
      syncMenuTriggers(willOpen);
      if (willOpen) {
        window.dispatchEvent(new CustomEvent("browsish:chrome-menu-opened", { detail: { anchor } }));
      }
    };

    const btnFit = document.getElementById("btn-fit-device");
    btnFit?.addEventListener("click", async () => {
      closeChromeMenu();
      await this.fitToCurrentDevice();
    });
    document.getElementById("btn-menu-reload")?.addEventListener("click", () => {
      closeChromeMenu();
      this.cb.navAction(2);
    });
    document.getElementById("btn-find-in-page")?.addEventListener("click", () => {
      closeChromeMenu();
      this.cb.openFind?.();
    });
    document.getElementById("btn-menu-people")?.addEventListener("click", () => {
      closeChromeMenu();
      this.cb.togglePeople?.();
    });
    document.getElementById("btn-menu-markup")?.addEventListener("click", () => {
      closeChromeMenu();
      this.cb.toggleMarkup?.();
    });
    document.getElementById("btn-menu-chat")?.addEventListener("click", () => {
      closeChromeMenu();
      this.cb.toggleChat?.();
    });
    this.btnInbox?.addEventListener("click", () => {
      closeChromeMenu();
      this.openDrawer("inbox");
    });
    this.btnExtensions?.addEventListener("click", () => {
      closeChromeMenu();
      this.openDrawer("extensions");
    });
    document.getElementById("btn-vault")?.addEventListener("click", () => {
      closeChromeMenu();
      const vault = this.vault();
      if (vault) void this.clickExtensionAction(vault);
      else this.openDrawer("extensions");
    });
    document.getElementById("btn-chrome-settings")?.addEventListener("click", () => {
      closeChromeMenu();
      this.openDrawer("browser");
    });
    document.getElementById("btn-devtools")?.addEventListener("click", () => {
      closeChromeMenu();
      this.cb.toggleDevTools?.();
    });
    this.btnMenu?.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleChromeMenu("desktop");
    });
    chromeMenuBackdrop?.addEventListener("click", () => {
      closeChromeMenu();
    });
    document.addEventListener("click", (e) => {
      if (!chromeMenu || !chromeMenu.classList.contains("open")) return;
      const t = e.target;
      if (
        t instanceof Node &&
        !chromeMenu.contains(t) &&
        !this.btnMenu?.contains(t) &&
        !this.mobileMenuBtn?.contains(t)
      ) {
        closeChromeMenu();
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && chromeMenu?.classList.contains("open")) {
        closeChromeMenu();
      }
    });
    window.addEventListener("browsish:close-chrome-menu", closeChromeMenu);
    // Ahead of the page and the client's own shortcuts.
    window.addEventListener("keydown", (e) => this.onExtensionShortcut(e), { capture: true });
    window.addEventListener("browsish:update-available", (ev) => {
      const detail = (ev as CustomEvent<{ available?: boolean }>).detail;
      this.updateAvailable = Boolean(detail?.available);
      this.updateBadges();
    });

    document.getElementById("browsish-drawer-close")?.addEventListener("click", () => {
      this.closeDrawer();
    });
    this.drawerBackdrop?.addEventListener("click", (e) => {
      if (e.target === this.drawerBackdrop) this.closeDrawer();
    });

    document.querySelectorAll<HTMLButtonElement>(".drawer-tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.tab as typeof this.drawerTab;
        if (tab) this.switchDrawerTab(tab);
      });
    });

    // Mobile bottom bar actions
    this.mobileBackBtn?.addEventListener("click", () => this.cb.navAction(0));
    this.mobileFwdBtn?.addEventListener("click", () => this.cb.navAction(1));
    document.getElementById("m-btn-url")?.addEventListener("click", () => {
      this.openMobileUrlEditor();
    });
    this.mobileUrlForm?.addEventListener("submit", (e) => {
      e.preventDefault();
      this.submitMobileUrl();
    });
    this.mobileUrlInput?.addEventListener("input", () => {
      this.syncMobileUrlClearButton();
    });
    this.mobileUrlInput?.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.closeMobileUrlEditor();
      }
    });
    this.mobileUrlInput?.addEventListener("blur", () => {
      // Defer close slightly so tapping Clear/Cancel completes before collapsing.
      window.setTimeout(() => {
        if (document.activeElement !== this.mobileUrlInput) {
          this.closeMobileUrlEditor(false);
        }
      }, 120);
    });
    const keepInputFocus = (e: Event) => {
      e.preventDefault();
    };
    this.mobileUrlClear?.addEventListener("pointerdown", keepInputFocus);
    this.mobileUrlClear?.addEventListener("mousedown", keepInputFocus);
    this.mobileUrlClear?.addEventListener("click", () => {
      if (!this.mobileUrlInput) return;
      this.mobileUrlInput.value = "";
      this.syncMobileUrlClearButton();
      this.mobileUrlInput.focus();
    });
    document.getElementById("m-url-cancel")?.addEventListener("click", () => {
      this.closeMobileUrlEditor();
    });
    document.getElementById("m-btn-tabs")?.addEventListener("click", () => {
      this.openTabSheet();
    });
    this.mobileMenuBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleChromeMenu("mobile");
    });

    // Tab switcher sheet
    document.getElementById("tab-sheet-close")?.addEventListener("click", () => {
      this.closeTabSheet();
    });
    document.getElementById("tab-sheet-new")?.addEventListener("click", () => {
      this.cb.tabCreate();
      this.closeTabSheet();
    });
    this.tabSheetBackdrop?.addEventListener("click", (e) => {
      if (e.target === this.tabSheetBackdrop) this.closeTabSheet();
    });
  }

  private createSurfaces(): ExtensionSurfaces {
    const content = document.getElementById("viewport-wrap");
    return new ExtensionSurfaces(
      {
        readOnly: this.isReadOnly,
        createView: (canvas, choice, onEvent) => this.cb.createSurfaceView(canvas, choice, onEvent),
        devicePixelRatio: () => this.cb.getViewport().dpr,
        contentArea: () => content?.getBoundingClientRect() ?? new DOMRect(0, 0, innerWidth, innerHeight),
        popupAnchor: (extensionId) => this.popupAnchor(extensionId),
        describeExtension: (extensionId) => {
          const ext = this.extensions.find((e) => e.id === extensionId);
          return {
            name: ext?.name ?? "Extension",
            iconUrl: ext?.action?.icon_data_url || ext?.icon_data_url || null,
          };
        },
        closePopup: () => void this.postJson("/api/extensions/popup/close", {}),
        closeSidePanel: (extensionId) =>
          void this.postJson(`/api/extensions/${encodeURIComponent(extensionId)}/side-panel`, {
            tab_id: this.actionTabId(),
          }),
        focusPage: () => this.cb.focusPage(),
      },
      document.getElementById("ext-side-panel"),
    );
  }

  private createLoopinPanel(): LoopinPanel {
    const content = document.getElementById("viewport-wrap");
    return new LoopinPanel({
      apiPath,
      anchor: () => this.popupAnchor(LOOPIN_EXTENSION_ID),
      contentArea: () => content?.getBoundingClientRect() ?? new DOMRect(0, 0, innerWidth, innerHeight),
      iconUrl: () => {
        const ext = this.extensions.find((e) => e.id === LOOPIN_EXTENSION_ID);
        return ext?.icon_data_url || ext?.action?.icon_data_url || null;
      },
      activeTab: () => this.cb.getTabs().find((t) => t.tabId === this.cb.getActiveTabId()) ?? null,
      selectTab: (tabId) => this.cb.tabSelect(tabId),
      focusPage: () => this.cb.focusPage(),
      onAvailabilityChanged: () => this.renderExtensionStrip(),
    });
  }

  /** Whether `ext` is the Loopin built into the browser, whose panel this client draws. */
  private isBuiltInLoopin(ext: ExtensionRecord): boolean {
    return ext.id === LOOPIN_EXTENSION_ID && !ext.action?.popup_url;
  }

  /**
   * The toolbar button a popup hangs from: its extension's action, else the extensions
   * menu (as Chrome anchors popups of unpinned extensions).
   */
  private popupAnchor(extensionId: string | null): HTMLElement | null {
    const action = extensionId
      ? this.extStrip?.querySelector<HTMLElement>(`[data-extension-id="${extensionId}"]`)
      : null;
    return action ?? this.btnExtensions;
  }

  private setupVisualViewport(): void {
    const vv = window.visualViewport;
    if (!vv) return;
    const syncHeight = () => {
      const app = document.getElementById("app");
      if (!app) return;
      // Keep app height matched to visualViewport when the iOS keyboard slides up.
      if (vv.height > 150) {
        app.style.height = `${Math.round(vv.height)}px`;
      }
      window.scrollTo(0, 0);
    };
    vv.addEventListener("resize", syncHeight);
    vv.addEventListener("scroll", syncHeight);
  }

  private setupServiceWorkerAndPush(): void {
    if (!("serviceWorker" in navigator)) return;
    const basePath = getBasePath();
    // Register scoped SW when served under /b/ or /i/<token>/ (Cloudflare PWA).
    if (basePath.startsWith("/i/") || basePath === "/b/") {
      this.pushSupported =
        window.isSecureContext && "PushManager" in window && "Notification" in window;
      navigator.serviceWorker
        .register(`${basePath}sw.js`, { scope: basePath })
        .then(async (reg) => {
          if (this.pushSupported && reg.pushManager) {
            const existing = await reg.pushManager.getSubscription();
            this.pushSubscribed = Boolean(existing);
            if (this.drawerOpen) this.renderDrawerBody();
          }
        })
        .catch(() => {
          // SW optional in dev/non-HTTPS environments
        });
    }
  }

  private readLinkClasses(): void {
    this.isReadOnly = document.body.classList.contains("browsish-readonly");
    this.isTabLink = document.body.classList.contains("browsish-tablink");
  }

  /**
   * Whether this viewer uses the browser-wide panels (extensions, notifications, permissions,
   * events, the shared environment and viewport): a read-write link to the whole browser.
   */
  private get reachesBrowser(): boolean {
    return !this.isReadOnly && !this.isTabLink;
  }

  private async readCapabilities(): Promise<void> {
    try {
      const res = await fetch(apiPath("/api/capabilities"));
      if (res.ok) {
        const caps = (await res.json()) as {
          full_chrome?: boolean;
          unread_notifications?: number;
          devtools?: boolean;
          devtools_rev?: string | null;
        };
        this.fullChrome = Boolean(caps.full_chrome);
        if (typeof caps.devtools === "boolean") {
          this.cb.onDevToolsCapabilities?.(caps.devtools, caps.devtools_rev ?? null);
        }
        if (typeof caps.unread_notifications === "number") {
          this.unreadCount = caps.unread_notifications;
          this.updateBadges();
        }
      }
    } catch {
      // ignore
    }
  }

  private async initBackendState(): Promise<void> {
    // Re-check the link's classes in case the injected script ran after DOMContentLoaded.
    this.readLinkClasses();
    // The browser's capabilities include its unread notifications, which a tab link never sees.
    if (!this.isTabLink) await this.readCapabilities();
    if (this.reachesBrowser) {
      this.connectEventsWs();
      void this.refreshExtensions();
      this.setupEnvironmentPropagation();
    }
  }

  /**
   * Reports this device's color scheme and timezone so the remote browser matches it.
   * The first read-write client claims the environment; it then keeps it current.
   */
  private setupEnvironmentPropagation(): void {
    if (!this.reachesBrowser) return;
    void this.syncEnvironment(true);
    if (this.environmentListenersBound) return;
    this.environmentListenersBound = true;
    const resync = () => {
      if (this.reachesBrowser && this.ownsEnvironment) {
        void this.syncEnvironment(false);
      }
    };
    if (typeof window.matchMedia === "function") {
      window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", resync);
    }
    // There is no timezone change event; pick up a change (travel, OS setting) when the
    // user comes back to the page.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") resync();
    });
  }

  private async syncEnvironment(initial: boolean): Promise<void> {
    if (!this.reachesBrowser) return;
    try {
      const res = await fetch(apiPath("/api/environment"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...localEnvironment(), initial }),
      });
      if (res.ok && initial) {
        const data = (await res.json()) as { applied?: boolean };
        if (data.applied) {
          this.ownsEnvironment = true;
        }
      }
    } catch {
      // ignore if server is still waking up
    }
  }

  public async fitToCurrentDevice(): Promise<void> {
    if (!this.reachesBrowser) return;
    const vp = this.cb.applyLocalResize();
    this.ownsEnvironment = true;
    try {
      await fetch(apiPath("/api/viewport"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          width: vp.w,
          height: vp.h,
          dpr: vp.dpr,
          ...localEnvironment(),
        }),
      });
    } catch {
      // ignore transient network failure; WS ViewportResize already sent
    }
  }

  /** Drops (true) or re-opens (false) the browser events connection, alongside the stream. */
  public setPaused(paused: boolean): void {
    this.paused = paused;
    if (this.eventsReconnectTimer !== null) {
      window.clearTimeout(this.eventsReconnectTimer);
      this.eventsReconnectTimer = null;
    }
    if (paused) {
      this.eventsWs?.close();
    } else {
      this.connectEventsWs();
    }
    this.surfaces.setPaused(paused);
    if (paused) this.loopin.close(false);
  }

  private connectEventsWs(): void {
    if (!this.reachesBrowser || this.paused) return;
    if (this.eventsWs && this.eventsWs.readyState <= WebSocket.OPEN) return;
    try {
      const ws = new WebSocket(wsEventsUrl());
      this.eventsWs = ws;
      ws.addEventListener("message", (e) => {
        if (typeof e.data !== "string") return;
        try {
          this.handleEvent(JSON.parse(e.data) as Record<string, unknown>);
        } catch {
          // ignore malformed event
        }
      });
      ws.addEventListener("close", (ev) => {
        if (this.eventsWs === ws) this.eventsWs = null;
        // Reconnecting to a browser put to sleep would wake it; the viewer wakes it instead.
        if (this.paused || ev.code === WS_CLOSE_ASLEEP) return;
        if (this.eventsReconnectTimer !== null) window.clearTimeout(this.eventsReconnectTimer);
        this.eventsReconnectTimer = window.setTimeout(() => this.connectEventsWs(), 2500);
      });
      ws.addEventListener("error", () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
  }

  private handleEvent(ev: Record<string, unknown>): void {
    const type = String(ev.type ?? "");
    switch (type) {
      case "events.snapshot": {
        this.fullChrome = Boolean(ev.full_chrome ?? this.fullChrome);
        if (Array.isArray(ev.prompts)) {
          this.pendingPrompts = ev.prompts as PromptRecord[];
        }
        if (Array.isArray(ev.tab_groups)) {
          this.tabGroups = ev.tab_groups as SharedTabGroupSummary[];
          this.cb.onTabGroupsChange?.(this.tabGroups);
        }
        if (Array.isArray(ev.notifications)) {
          this.notifications = ev.notifications as NotificationRecord[];
        }
        if (typeof ev.unread_count === "number") {
          this.unreadCount = ev.unread_count;
        }
        this.renderPrompts();
        this.updateBadges();
        if (this.drawerOpen) this.renderDrawerBody();
        // Sent on every connect: badges may have changed while this page was not listening.
        this.scheduleExtensionsRefresh();
        break;
      }
      case "tab_groups.updated": {
        if (Array.isArray(ev.groups)) {
          this.tabGroups = ev.groups as SharedTabGroupSummary[];
          this.cb.onTabGroupsChange?.(this.tabGroups);
          this.renderPrompts();
        }
        break;
      }
      case "prompt.opened": {
        const p = ev.prompt as PromptRecord | undefined;
        if (!p) return;
        this.pendingPrompts = [
          ...this.pendingPrompts.filter((x) => x.id !== p.id),
          p,
        ];
        this.renderPrompts();
        break;
      }
      case "prompt.resolved": {
        const p = ev.prompt as PromptRecord | undefined;
        if (!p) return;
        this.pendingPrompts = this.pendingPrompts.filter((x) => x.id !== p.id);
        this.renderPrompts();
        break;
      }
      case "notification.shown": {
        const n = ev.notification as NotificationRecord | undefined;
        if (!n) return;
        this.notifications = [n, ...this.notifications.filter((x) => x.id !== n.id)].slice(
          0,
          100,
        );
        this.unreadCount =
          typeof ev.unread_count === "number" ? ev.unread_count : this.unreadCount + 1;
        this.updateBadges();
        this.showNotificationToast(n);
        if (this.drawerOpen && this.drawerTab === "inbox") this.renderDrawerBody();
        break;
      }
      case "notification.updated":
      case "notification.closed": {
        const n = ev.notification as NotificationRecord | undefined;
        if (n) {
          this.notifications = this.notifications.map((x) => (x.id === n.id ? n : x));
        }
        if (typeof ev.unread_count === "number") this.unreadCount = ev.unread_count;
        this.updateBadges();
        if (this.drawerOpen && this.drawerTab === "inbox") this.renderDrawerBody();
        break;
      }
      case "notifications.read_all": {
        this.notifications = this.notifications.map((n) => ({ ...n, read: true }));
        this.unreadCount = 0;
        this.updateBadges();
        if (this.drawerOpen && this.drawerTab === "inbox") this.renderDrawerBody();
        break;
      }
      case "notifications.cleared": {
        this.notifications = this.notifications.filter((n) => n.state === "shown");
        if (typeof ev.unread_count === "number") this.unreadCount = ev.unread_count;
        this.updateBadges();
        if (this.drawerOpen && this.drawerTab === "inbox") this.renderDrawerBody();
        break;
      }
      case "extensions.changed":
      case "extension.action_updated":
      case "extension.service_worker": {
        this.scheduleExtensionsRefresh();
        break;
      }
      case "extension.log": {
        const entry = ev.entry as ExtensionLogEntry | undefined;
        if (!entry) break;
        const list = this.extensionLogs.get(entry.extension_id);
        if (list) {
          list.push(entry);
          if (list.length > 500) list.splice(0, list.length - 500);
        }
        if (this.drawerOpen && this.drawerTab === "extensions" && this.openLogPanels.has(entry.extension_id)) {
          this.renderDrawerBody();
        }
        break;
      }
      case "permission.updated": {
        if (this.drawerOpen && this.drawerTab === "permissions") {
          void this.refreshPermissions();
        }
        break;
      }
    }
  }

  public setConnectionState(connected: boolean, label: string): void {
    const justConnected = connected && !this.wasConnected;
    this.wasConnected = connected;
    if (justConnected && this.reachesBrowser) {
      this.setupEnvironmentPropagation();
    }
    if (connected) {
      this.wakeOverlay.hide();
    } else if (!this.isReadOnly && (label.includes("reconnect") || label.includes("waking"))) {
      this.wakeOverlay.showWaking(
        label.includes("reconnect") ? "Waking your cloud browser…" : label,
      );
    }
  }

  /** The browser fell asleep for lack of use: say so until someone wakes it (`onWake`). */
  public showAsleep(onWake: () => void): void {
    this.wakeOverlay.showAsleep(onWake);
  }

  /** The browser could not be reached and nothing retries: say why until someone does. */
  public showConnectionFailed(message: string, onReload: () => void): void {
    this.wakeOverlay.showFailed(message, onReload);
  }

  /** Hides any waking/asleep overlay (e.g. while showing a multi-device session choice modal). */
  public hideWakeOverlay(): void {
    this.wakeOverlay.hide();
  }

  public showMobileAddress(url: string, title: string): void {
    if (this.mobileUrlLabel) {
      const host = displayHost(url);
      this.mobileUrlLabel.textContent = host;
      this.mobileUrlLabel.title = title || url;
      const mobileRevealLabel = document.getElementById("mobile-reveal-label");
      if (mobileRevealLabel) mobileRevealLabel.textContent = host;
    }
  }

  public updateHistoryButtons(canGoBack: boolean, canGoForward: boolean): void {
    if (this.mobileBackBtn) this.mobileBackBtn.disabled = !canGoBack;
    if (this.mobileFwdBtn) this.mobileFwdBtn.disabled = !canGoForward;
  }

  public onTabsUpdate(tabs: TabInfo[], activeTabId: number): void {
    const pageTabs = tabs.filter((t) => t.kind === "tab");
    if (this.mobileTabCount) {
      this.mobileTabCount.textContent = String(Math.max(1, pageTabs.length));
    }
    if (this.tabSheetOpen) {
      this.renderTabSheet(this.cb.getTabs(), activeTabId);
    }
    this.surfaces.sync(tabs);
  }

  private async postJson(path: string, body: unknown): Promise<Record<string, unknown> | null> {
    try {
      const res = await fetch(apiPath(path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        this.showToast("Extension", String(data.error ?? `HTTP ${res.status}`));
        return null;
      }
      return data;
    } catch (err) {
      this.showToast("Extension", String(err));
      return null;
    }
  }

  private updateBadges(): void {
    const showDot = this.unreadCount > 0 || this.updateAvailable;
    if (this.inboxBadge) {
      this.inboxBadge.textContent = this.unreadCount > 99 ? "99+" : String(this.unreadCount);
      this.inboxBadge.classList.toggle("visible", this.unreadCount > 0);
    }
    if (this.menuDot) {
      this.menuDot.classList.toggle("show", showDot);
    }
    if (this.mobileInboxDot) {
      this.mobileInboxDot.classList.toggle("visible", showDot);
    }
  }

  private renderPrompts(): void {
    // 1. Permission prompts or off-site shared destination prompts -> inline top banner
    const permPrompt = this.pendingPrompts.find((p) => p.kind === "permission");
    const destPrompt = !permPrompt
      ? (this.tabGroups.find((g) => g.pending_prompt !== null)?.pending_prompt ?? null)
      : null;
    if (this.promptBar) {
      if (!permPrompt && !destPrompt) {
        this.promptBar.classList.remove("open");
        this.promptBar.innerHTML = "";
      } else if (permPrompt) {
        this.promptBar.innerHTML = "";
        const icon = document.createElement("span");
        icon.className = "prompt-icon";
        icon.textContent = "🔐";

        const textWrap = document.createElement("div");
        textWrap.className = "prompt-text";
        const originEl = document.createElement("strong");
        originEl.textContent = permPrompt.origin || "This site";
        const msgEl = document.createElement("span");
        msgEl.textContent =
          permPrompt.permissions.length > 0
            ? ` wants to use ${permPrompt.permissions.join(", ")}`
            : ` — ${permPrompt.message}`;
        textWrap.append(originEl, msgEl);

        const actions = document.createElement("div");
        actions.className = "prompt-actions";

        const mkBtn = (label: string, action: string, cls: string) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = `prompt-btn ${cls}`;
          b.textContent = label;
          b.addEventListener("click", () => {
            void this.resolvePrompt(permPrompt.id, action);
          });
          return b;
        };

        actions.append(
          mkBtn("Allow", "accept", "allow"),
          mkBtn("Allow once", "accept_once", "once"),
          mkBtn("Block", "deny", "deny"),
          mkBtn("×", "dismiss", "dismiss"),
        );

        this.promptBar.append(icon, textWrap, actions);
        this.promptBar.classList.add("open");
      } else if (destPrompt) {
        this.promptBar.innerHTML = "";
        const icon = document.createElement("span");
        icon.className = "prompt-icon";
        icon.textContent = "🔗";

        const textWrap = document.createElement("div");
        textWrap.className = "prompt-text";
        const hostEl = document.createElement("strong");
        hostEl.textContent = destPrompt.site;
        const guestLabel = destPrompt.guest_count === 1 ? "1 guest" : `${destPrompt.guest_count} guests`;
        const msgEl = document.createElement("span");
        msgEl.textContent = ` is outside this shared tab group (${guestLabel} waiting). Share this site with guests?`;
        textWrap.append(hostEl, msgEl);

        const actions = document.createElement("div");
        actions.className = "prompt-actions";

        const yesBtn = document.createElement("button");
        yesBtn.type = "button";
        yesBtn.className = "prompt-btn allow";
        yesBtn.textContent = "Yes, share";
        yesBtn.addEventListener("click", () => {
          void this.decideShareDestination(destPrompt.group_id, destPrompt.site, true);
        });

        const noBtn = document.createElement("button");
        noBtn.type = "button";
        noBtn.className = "prompt-btn deny";
        noBtn.textContent = "No";
        noBtn.addEventListener("click", () => {
          void this.decideShareDestination(destPrompt.group_id, destPrompt.site, false);
        });

        actions.append(yesBtn, noBtn);
        this.promptBar.append(icon, textWrap, actions);
        this.promptBar.classList.add("open");
      }
    }

    // 2. JavaScript dialogs -> modal dialog
    const jsPrompt = this.pendingPrompts.find((p) => p.kind === "javascript_dialog");
    if (this.jsDialogBackdrop) {
      if (!jsPrompt) {
        this.jsDialogBackdrop.classList.remove("open");
        this.jsDialogBackdrop.innerHTML = "";
      } else {
        this.jsDialogBackdrop.innerHTML = "";
        const card = document.createElement("div");
        card.className = "js-dialog-card";

        const hdr = document.createElement("div");
        hdr.className = "js-dialog-title";
        hdr.textContent = `${displayHost(jsPrompt.origin || "") || "This page"} says:`;

        const msg = document.createElement("div");
        msg.className = "js-dialog-msg";
        msg.textContent = jsPrompt.message || "(empty message)";

        card.append(hdr, msg);

        let promptInput: HTMLInputElement | null = null;
        if (jsPrompt.dialog_type === "prompt") {
          promptInput = document.createElement("input");
          promptInput.type = "text";
          promptInput.className = "js-dialog-input";
          promptInput.value = jsPrompt.default_prompt ?? "";
          card.append(promptInput);
        }

        const btnRow = document.createElement("div");
        btnRow.className = "js-dialog-actions";

        if (jsPrompt.dialog_type !== "alert") {
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "prompt-btn dismiss";
          cancelBtn.textContent = "Cancel";
          cancelBtn.addEventListener("click", () => {
            void this.resolvePrompt(jsPrompt.id, "dismiss");
          });
          btnRow.append(cancelBtn);
        }

        const okBtn = document.createElement("button");
        okBtn.type = "button";
        okBtn.className = "prompt-btn allow";
        okBtn.textContent = "OK";
        okBtn.addEventListener("click", () => {
          void this.resolvePrompt(jsPrompt.id, "accept", promptInput?.value);
        });
        btnRow.append(okBtn);

        card.append(btnRow);
        this.jsDialogBackdrop.append(card);
        this.jsDialogBackdrop.classList.add("open");
        if (promptInput) {
          promptInput.focus();
          promptInput.select();
        } else {
          okBtn.focus();
        }
      }
    }
  }

  public async decideShareDestination(
    groupId: number,
    site: string,
    allow: boolean,
  ): Promise<void> {
    try {
      await fetch(apiPath(`/api/tab-groups/${groupId}/destination`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ site, allow }),
      });
    } catch {
      // ignore
    }
  }

  public async openTabInSharedGroup(groupId: number, url?: string): Promise<void> {
    try {
      await fetch(apiPath(`/api/tab-groups/${groupId}/tabs`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(url ? { url } : {}),
      });
    } catch {
      // ignore
    }
  }

  public async addTabToSharedGroup(groupId: number, tabId: number): Promise<void> {
    try {
      await fetch(apiPath(`/api/tab-groups/${groupId}/tabs`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tab_id: tabId }),
      });
    } catch {
      // ignore
    }
  }

  public async removeTabFromSharedGroup(groupId: number, tabId: number): Promise<void> {
    try {
      await fetch(apiPath(`/api/tab-groups/${groupId}/tabs/${tabId}`), {
        method: "DELETE",
      });
    } catch {
      // ignore
    }
  }

  private async resolvePrompt(
    id: string,
    action: string,
    promptText?: string,
  ): Promise<void> {
    this.pendingPrompts = this.pendingPrompts.filter((p) => p.id !== id);
    this.renderPrompts();
    try {
      await fetch(apiPath(`/api/prompts/${encodeURIComponent(id)}/resolve`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          decided_by: "user",
          ...(promptText !== undefined ? { prompt_text: promptText } : {}),
        }),
      });
    } catch {
      // ignore
    }
  }

  private showNotificationToast(n: NotificationRecord): void {
    this.presentToast(displayHost(n.origin), n.title || "Notification", n.body, {
      onClick: () =>
        void fetch(apiPath(`/api/notifications/${encodeURIComponent(n.id)}/click`), { method: "POST" }),
      onClose: () =>
        void fetch(apiPath(`/api/notifications/${encodeURIComponent(n.id)}/dismiss`), { method: "POST" }),
    });
  }

  private showToast(title: string, message: string): void {
    this.presentToast("browsish", title, message, {});
  }

  private presentToast(
    origin: string,
    title: string,
    message: string,
    handlers: { onClick?: () => void; onClose?: () => void },
  ): void {
    if (!this.notifToast) return;
    this.notifToast.innerHTML = "";

    const bodyWrap = document.createElement("div");
    bodyWrap.className = "notif-toast-body";
    bodyWrap.addEventListener("click", () => {
      this.notifToast?.classList.remove("open");
      handlers.onClick?.();
    });

    const originEl = document.createElement("div");
    originEl.className = "notif-toast-origin";
    originEl.textContent = origin;

    const titleEl = document.createElement("div");
    titleEl.className = "notif-toast-title";
    titleEl.textContent = title;

    const textEl = document.createElement("div");
    textEl.className = "notif-toast-msg";
    textEl.textContent = message;

    bodyWrap.append(originEl, titleEl, textEl);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "notif-toast-close";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.notifToast?.classList.remove("open");
      handlers.onClose?.();
    });

    this.notifToast.append(bodyWrap, closeBtn);
    this.notifToast.classList.add("open");
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.notifToast?.classList.remove("open");
    }, 6500);
  }

  private scheduleExtensionsRefresh(): void {
    if (this.refreshExtensionsTimer !== null) return;
    this.refreshExtensionsTimer = window.setTimeout(() => {
      this.refreshExtensionsTimer = null;
      void this.refreshExtensions();
    }, 150);
  }

  public async refreshExtensions(): Promise<void> {
    if (!this.reachesBrowser) return;
    try {
      const res = await fetch(apiPath("/api/extensions"));
      if (!res.ok) return;
      const data = (await res.json()) as { extensions?: ExtensionRecord[] };
      this.extensions = Array.isArray(data.extensions) ? data.extensions : [];
      this.renderExtensionStrip();
      this.renderVaultItem();
      if (!this.loopin.available && this.extensions.some((e) => e.enabled && this.isBuiltInLoopin(e))) {
        void this.loopin.probe();
      }
      if (this.drawerOpen && this.drawerTab === "extensions") {
        this.renderDrawerBody();
      }
    } catch {
      // ignore
    }
  }

  /** The user's password manager, once connected. */
  private vault(): ExtensionRecord | undefined {
    return this.extensions.find((e) => e.vault && e.enabled);
  }

  private renderVaultItem(): void {
    const label = document.getElementById("vault-label");
    if (label) label.textContent = this.vault() ? "Open your vault" : "Connect your vault";
  }

  private renderExtensionStrip(): void {
    if (!this.extStrip) return;
    this.extStrip.innerHTML = "";
    // Hide Browsish's internal background WebAuthn bridge from the user toolbar.
    const HIDDEN_SYSTEM_EXTENSIONS = new Set(["iagklnaimhfefaiehblgbfcebkpllaom"]);
    const withAction = this.extensions.filter(
      (e) =>
        e.enabled &&
        !e.is_component &&
        e.action &&
        !HIDDEN_SYSTEM_EXTENSIONS.has(e.id) &&
        (this.loopin.available || !this.isBuiltInLoopin(e)),
    );
    this.surfaces.expect(withAction.some((e) => !this.isBuiltInLoopin(e)));
    // Pinned actions first, as in Chrome's toolbar.
    withAction.sort((a, b) => Number(Boolean(b.action?.pinned)) - Number(Boolean(a.action?.pinned)));
    for (const ext of withAction.slice(0, 6)) {
      const action = ext.action!;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ext-toolbar-btn";
      btn.dataset.extensionId = ext.id;
      btn.title = action.title || ext.name;
      const iconUrl = action.icon_data_url || ext.icon_data_url;
      if (iconUrl) {
        const img = document.createElement("img");
        img.src = iconUrl;
        img.alt = ext.name;
        btn.append(img);
      } else {
        const span = document.createElement("span");
        span.textContent = (ext.name[0] || "E").toUpperCase();
        btn.append(span);
      }
      if (action.badge_text) {
        const badge = document.createElement("span");
        badge.className = "ext-badge";
        badge.textContent = action.badge_text.slice(0, 4);
        if (!action.badge_background_color.endsWith("00")) {
          badge.style.background = action.badge_background_color;
        }
        if (!action.badge_text_color.endsWith("00")) {
          badge.style.color = action.badge_text_color;
        }
        btn.append(badge);
      }
      btn.disabled = !action.enabled;
      btn.addEventListener("click", () => void this.clickExtensionAction(ext));
      this.extStrip.append(btn);
    }
  }

  /**
   * A real toolbar click: Chrome grants activeTab and opens the popup (if any). Clicking
   * the action of the popup that is showing closes it.
   */
  private async clickExtensionAction(ext: ExtensionRecord): Promise<void> {
    if (this.isBuiltInLoopin(ext)) {
      this.loopin.toggle();
      return;
    }
    if (this.surfaces.popupExtensionId() === ext.id) {
      this.surfaces.dismissPopup(true);
      return;
    }
    const reply = await this.postJson(`/api/extensions/${encodeURIComponent(ext.id)}/action`, {
      tab_id: this.actionTabId(),
    });
    if (reply?.result === "clicked") {
      this.showToast(ext.name, "Action clicked");
    }
  }

  /** Runs the extension command `e` is the shortcut of, if any, as Chrome does. */
  private onExtensionShortcut(e: KeyboardEvent): void {
    const found = findShortcut(this.extensions, e);
    if (!found) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    const { extension, command } = found;
    if (command.name === "_execute_action") {
      void this.clickExtensionAction(extension);
      return;
    }
    const path = `/api/extensions/${encodeURIComponent(extension.id)}/commands/${encodeURIComponent(command.name)}`;
    void this.postJson(path, { tab_id: this.actionTabId() });
  }

  /** The browser tab toolbar clicks apply to: the shown one (else the server picks). */
  private actionTabId(): number | undefined {
    return this.cb.getActiveTabId() || undefined;
  }

  private async loadExtensionLogs(extensionId: string): Promise<void> {
    try {
      const res = await fetch(apiPath(`/api/extensions/${encodeURIComponent(extensionId)}/logs?limit=500`));
      if (!res.ok) return;
      const data = (await res.json()) as { entries?: ExtensionLogEntry[] };
      this.extensionLogs.set(extensionId, data.entries ?? []);
      if (this.drawerOpen && this.drawerTab === "extensions") this.renderDrawerBody();
    } catch {
      // ignore
    }
  }

  private async refreshPermissions(): Promise<void> {
    if (!this.reachesBrowser) return;
    try {
      const res = await fetch(apiPath("/api/permissions"));
      if (!res.ok) return;
      const data = (await res.json()) as { permissions?: PermissionEntry[] };
      this.permissions = Array.isArray(data.permissions) ? data.permissions : [];
      if (this.drawerOpen && this.drawerTab === "permissions") {
        this.renderDrawerBody();
      }
    } catch {
      // ignore
    }
  }

  private async refreshNotifications(): Promise<void> {
    if (!this.reachesBrowser) return;
    try {
      const res = await fetch(apiPath("/api/notifications"));
      if (!res.ok) return;
      const data = (await res.json()) as {
        notifications?: NotificationRecord[];
        unread_count?: number;
      };
      this.notifications = Array.isArray(data.notifications) ? data.notifications : [];
      if (typeof data.unread_count === "number") this.unreadCount = data.unread_count;
      this.updateBadges();
      if (this.drawerOpen && this.drawerTab === "inbox") {
        this.renderDrawerBody();
      }
    } catch {
      // ignore
    }
  }

  public openDrawer(tab: typeof this.drawerTab): void {
    this.drawerOpen = true;
    this.drawerBackdrop?.classList.add("open");
    this.switchDrawerTab(tab);
  }

  public closeDrawer(): void {
    this.drawerOpen = false;
    this.drawerBackdrop?.classList.remove("open");
  }

  private switchDrawerTab(tab: typeof this.drawerTab): void {
    this.drawerTab = tab;
    document.querySelectorAll<HTMLButtonElement>(".drawer-tab-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tab);
    });
    if (tab === "inbox") void this.refreshNotifications();
    if (tab === "extensions") void this.refreshExtensions();
    if (tab === "permissions") void this.refreshPermissions();
    this.renderDrawerBody();
  }

  private renderDrawerBody(): void {
    const body = this.drawerBody;
    if (!body) return;
    body.innerHTML = "";

    if (this.drawerTab === "inbox") {
      this.renderInboxTab(body);
    } else if (this.drawerTab === "extensions") {
      this.renderExtensionsTab(body);
    } else if (this.drawerTab === "permissions") {
      this.renderPermissionsTab(body);
    } else {
      this.renderBrowserTab(body);
    }
  }

  private renderInboxTab(body: HTMLElement): void {
    const toolbar = document.createElement("div");
    toolbar.className = "drawer-row-actions";

    const btnReadAll = document.createElement("button");
    btnReadAll.type = "button";
    btnReadAll.className = "drawer-btn";
    btnReadAll.textContent = "Mark all read";
    btnReadAll.addEventListener("click", async () => {
      await fetch(apiPath("/api/notifications/read-all"), { method: "POST" });
      await this.refreshNotifications();
    });

    const btnClear = document.createElement("button");
    btnClear.type = "button";
    btnClear.className = "drawer-btn";
    btnClear.textContent = "Clear closed";
    btnClear.addEventListener("click", async () => {
      await fetch(apiPath("/api/notifications"), { method: "DELETE" });
      await this.refreshNotifications();
    });

    const btnTest = document.createElement("button");
    btnTest.type = "button";
    btnTest.className = "drawer-btn";
    btnTest.textContent = "Test alert";
    btnTest.addEventListener("click", async () => {
      await fetch(apiPath("/api/notifications/test"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Browsish Test Notification",
          body: "Inline inbox & device push alerts are connected.",
        }),
      });
    });

    toolbar.append(btnReadAll, btnClear, btnTest);
    body.append(toolbar);

    // iOS / Web Push section
    const pushCard = document.createElement("div");
    pushCard.className = "drawer-card";
    const pushTitle = document.createElement("div");
    pushTitle.className = "drawer-card-title";
    pushTitle.textContent = "Device Push Notifications (iOS / Web Push)";
    const pushDesc = document.createElement("div");
    pushDesc.className = "drawer-card-sub";
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as unknown as { standalone?: boolean }).standalone === true;
    const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (isIos && !isStandalone) {
      pushDesc.textContent =
        "To receive iOS Lock Screen alerts, tap Share → Add to Home Screen first, then open the installed app.";
    } else if (!this.pushSupported) {
      pushDesc.textContent =
        "Web Push activates automatically when opened over HTTPS via a Browsish read-write link.";
    } else {
      pushDesc.textContent = this.pushSubscribed
        ? "Enabled — site notifications in this cloud browser will alert this device."
        : "Forward site notifications to this device even while the app is closed.";
    }
    pushCard.append(pushTitle, pushDesc);
    if (this.pushSupported) {
      const pushBtn = document.createElement("button");
      pushBtn.type = "button";
      pushBtn.className = `drawer-btn ${this.pushSubscribed ? "" : "primary"}`;
      pushBtn.style.marginTop = "8px";
      pushBtn.textContent = this.pushSubscribed
        ? "Disable Push Alerts"
        : "Enable Push Alerts";
      pushBtn.addEventListener("click", () => void this.toggleWebPush(pushBtn));
      pushCard.append(pushBtn);
    }
    body.append(pushCard);

    if (this.notifications.length === 0) {
      const empty = document.createElement("div");
      empty.className = "drawer-empty";
      empty.textContent = "No notifications yet.";
      body.append(empty);
      return;
    }

    for (const n of this.notifications) {
      const item = document.createElement("div");
      item.className = `drawer-card notif-item${n.read ? "" : " unread"}`;

      const top = document.createElement("div");
      top.className = "notif-item-top";
      const orig = document.createElement("span");
      orig.className = "notif-origin";
      orig.textContent = displayHost(n.origin);
      const ago = document.createElement("span");
      ago.className = "notif-ago";
      ago.textContent = formatTimeAgo(n.created_at_ms);
      top.append(orig, ago);

      const title = document.createElement("div");
      title.className = "drawer-card-title";
      title.textContent = n.title;

      const text = document.createElement("div");
      text.className = "drawer-card-sub";
      text.textContent = n.body;

      const row = document.createElement("div");
      row.className = "drawer-row-actions";
      row.style.marginTop = "8px";

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "drawer-btn primary";
      openBtn.textContent = "Open";
      openBtn.addEventListener("click", async () => {
        await fetch(apiPath(`/api/notifications/${encodeURIComponent(n.id)}/click`), {
          method: "POST",
        });
        this.closeDrawer();
      });

      const dismissBtn = document.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.className = "drawer-btn";
      dismissBtn.textContent = "Dismiss";
      dismissBtn.addEventListener("click", async () => {
        await fetch(apiPath(`/api/notifications/${encodeURIComponent(n.id)}/dismiss`), {
          method: "POST",
        });
        await this.refreshNotifications();
      });

      row.append(openBtn, dismissBtn);
      item.append(top, title, text, row);
      body.append(item);
    }
  }

  private async toggleWebPush(btn: HTMLButtonElement): Promise<void> {
    btn.disabled = true;
    try {
      const reg = await navigator.serviceWorker.ready;
      const basePath = getBasePath();
      if (this.pushSubscribed) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await fetch(`${basePath}_browsish/push/subscribe`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ endpoint: sub.endpoint }),
          });
          await sub.unsubscribe();
        }
        this.pushSubscribed = false;
      } else {
        const perm = await Notification.requestPermission();
        if (perm !== "granted") {
          btn.textContent = "Permission denied";
          return;
        }
        const keyRes = await fetch(`${basePath}_browsish/push/vapid-public-key`);
        if (!keyRes.ok) throw new Error("VAPID key unavailable");
        const { publicKey } = (await keyRes.json()) as { publicKey: string };
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
        });
        const saveRes = await fetch(`${basePath}_browsish/push/subscribe`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(sub.toJSON()),
        });
        if (!saveRes.ok) throw new Error("Failed to register subscription");
        this.pushSubscribed = true;
      }
      this.renderDrawerBody();
    } catch (err) {
      btn.textContent = err instanceof Error ? err.message : "Push failed";
    } finally {
      btn.disabled = false;
    }
  }

  private renderExtensionsTab(body: HTMLElement): void {
    if (this.fullChrome && !this.extensions.some((e) => e.vault)) body.append(this.renderVaultCard());
    body.append(this.renderInstallCard(), this.renderLoadUnpackedCard());

    const userExts = this.extensions.filter((e) => !e.is_component);
    if (userExts.length === 0) {
      const empty = document.createElement("div");
      empty.className = "drawer-empty";
      empty.textContent = this.fullChrome
        ? "No Chrome extensions installed yet."
        : "Extensions require full Chrome mode.";
      body.append(empty);
      return;
    }
    for (const ext of userExts) {
      body.append(this.renderExtensionCard(ext));
    }
  }

  private drawerButton(label: string, onClick: () => void | Promise<void>, variant = ""): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `drawer-btn ${variant}`.trim();
    btn.textContent = label;
    btn.addEventListener("click", () => void onClick());
    return btn;
  }

  private drawerCard(titleText: string, subText: string): HTMLDivElement {
    const card = document.createElement("div");
    card.className = "drawer-card";
    const title = document.createElement("div");
    title.className = "drawer-card-title";
    title.textContent = titleText;
    const sub = document.createElement("div");
    sub.className = "drawer-card-sub";
    sub.textContent = subText;
    card.append(title, sub);
    return card;
  }

  private renderVaultCard(): HTMLElement {
    const card = this.drawerCard(
      "Connect your vault",
      "Fill in logins here from Bitwarden, or from your own Vaultwarden server (choose self-hosted when you sign in). " +
        "Agents cannot see into the vault. They can use the sites you sign in to.",
    );
    const status = document.createElement("div");
    status.className = "drawer-status";
    const row = document.createElement("div");
    row.className = "drawer-row-actions";
    const install = this.drawerButton(
      "Add Bitwarden",
      async () => {
        install.disabled = true;
        status.textContent = "Downloading & installing…";
        const reply = await this.postJson("/api/extensions/install", { store_id_or_url: BITWARDEN_ID });
        const pinned = reply && (await this.postJson(`/api/extensions/${BITWARDEN_ID}/pin`, { pinned: true }));
        if (!pinned) {
          install.disabled = false;
          status.textContent = "Install failed";
          return;
        }
        await this.refreshExtensions();
        // Bitwarden opens a page of its own that says to sign in from its toolbar button.
        this.closeDrawer();
      },
      "primary",
    );
    row.append(install);
    card.append(row, status);
    return card;
  }

  private renderInstallCard(): HTMLElement {
    const card = this.drawerCard(
      "Install Chrome Extension",
      "Paste a Chrome Web Store URL or 32-character extension ID, or upload a .crx file.",
    );
    const form = document.createElement("form");
    form.className = "drawer-install-form";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "drawer-input";
    input.placeholder = "https://chromewebstore.google.com/detail/... or ID";
    const installBtn = document.createElement("button");
    installBtn.type = "submit";
    installBtn.className = "drawer-btn primary";
    installBtn.textContent = "Install";
    const status = document.createElement("div");
    status.className = "drawer-status";

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const val = input.value.trim();
      if (!val) return;
      installBtn.disabled = true;
      status.textContent = "Downloading & installing…";
      const reply = await this.postJson("/api/extensions/install", { store_id_or_url: val });
      installBtn.disabled = false;
      if (reply) {
        status.textContent = `Installed ${(reply.extension as ExtensionRecord | undefined)?.name ?? "extension"}`;
        input.value = "";
        await this.refreshExtensions();
      } else {
        status.textContent = "Install failed";
      }
    });
    form.append(input, installBtn);

    const row = document.createElement("div");
    row.className = "drawer-row-actions";
    row.style.marginTop = "8px";
    row.append(
      this.drawerButton("Upload .crx file", () => {
        const f = document.createElement("input");
        f.type = "file";
        f.accept = ".crx";
        f.addEventListener("change", async () => {
          const file = f.files?.[0];
          if (!file) return;
          status.textContent = `Installing ${file.name}…`;
          const buf = new Uint8Array(await file.arrayBuffer());
          let bin = "";
          for (let i = 0; i < buf.length; i += 0x8000) {
            bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          }
          const reply = await this.postJson("/api/extensions/install", { filename: file.name, crx_base64: btoa(bin) });
          status.textContent = reply ? `Installed ${file.name}` : "Install failed";
          await this.refreshExtensions();
        });
        f.click();
      }),
      this.drawerButton("Open chrome://extensions", () => {
        this.cb.tabCreate("chrome://extensions");
        this.closeDrawer();
      }),
    );
    card.append(form, row, status);
    return card;
  }

  /** Uploads a zipped unpacked extension to `path` (load or reload). */
  private async uploadUnpacked(path: string, zip: Blob, status: HTMLElement): Promise<void> {
    status.textContent = "Uploading…";
    try {
      const res = await fetch(apiPath(path), {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: zip,
      });
      const data = (await res.json()) as { error?: string; extension?: ExtensionRecord };
      status.textContent = res.ok
        ? `Loaded ${data.extension?.name ?? "extension"} v${data.extension?.version ?? "?"} (${data.extension?.id ?? ""})`
        : data.error || `HTTP ${res.status}`;
    } catch (err) {
      status.textContent = String(err);
    }
    await this.refreshExtensions();
  }

  private pickFolder(onPicked: (zip: Blob) => void): void {
    const f = document.createElement("input");
    f.type = "file";
    f.webkitdirectory = true;
    f.addEventListener("change", async () => {
      if (!f.files?.length) return;
      onPicked(await zipPickedFolder(f.files));
    });
    f.click();
  }

  private renderLoadUnpackedCard(): HTMLElement {
    const card = this.drawerCard(
      "Load unpacked",
      "Load an extension you are developing (a folder with manifest.json), like chrome://extensions in developer mode. The id stays the same across reloads.",
    );
    const status = document.createElement("div");
    status.className = "drawer-status";

    const row = document.createElement("div");
    row.className = "drawer-row-actions";
    row.style.marginTop = "8px";
    row.append(
      // Uploads are slotted by manifest name, so every build folder (often
      // all called dist/) gets its own stable extension id.
      this.drawerButton("Choose folder…", () =>
        this.pickFolder((zip) => void this.uploadUnpacked("/api/extensions/unpacked", zip, status)),
      "primary"),
      this.drawerButton("Upload .zip", () => {
        const f = document.createElement("input");
        f.type = "file";
        f.accept = ".zip,application/zip";
        f.addEventListener("change", () => {
          const file = f.files?.[0];
          if (file) void this.uploadUnpacked("/api/extensions/unpacked", file, status);
        });
        f.click();
      }),
    );

    const form = document.createElement("form");
    form.className = "drawer-install-form";
    form.style.marginTop = "8px";
    const pathInput = document.createElement("input");
    pathInput.type = "text";
    pathInput.className = "drawer-input";
    pathInput.placeholder = "Path on the browser machine, e.g. /src/app/dist";
    const loadBtn = document.createElement("button");
    loadBtn.type = "submit";
    loadBtn.className = "drawer-btn";
    loadBtn.textContent = "Load path";
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const path = pathInput.value.trim();
      if (!path) return;
      status.textContent = "Loading…";
      const reply = await this.postJson("/api/extensions/unpacked", { path });
      const ext = reply?.extension as ExtensionRecord | undefined;
      status.textContent = ext ? `Loaded ${ext.name} v${ext.version} (${ext.id})` : "Load failed";
      await this.refreshExtensions();
    });
    form.append(pathInput, loadBtn);
    card.append(row, form, status);
    return card;
  }

  private renderExtensionCard(ext: ExtensionRecord): HTMLElement {
    const id = encodeURIComponent(ext.id);
    const card = document.createElement("div");
    card.className = "drawer-card ext-card";

    const hdr = document.createElement("div");
    hdr.className = "ext-card-hdr";
    const iconUrl = ext.action?.icon_data_url || ext.icon_data_url;
    if (iconUrl) {
      const img = document.createElement("img");
      img.className = "ext-card-icon";
      img.src = iconUrl;
      img.alt = ext.name;
      hdr.append(img);
    }
    const meta = document.createElement("div");
    meta.className = "ext-card-meta";
    const nm = document.createElement("div");
    nm.className = "drawer-card-title";
    nm.textContent = `${ext.name} v${ext.version}`;
    const desc = document.createElement("div");
    desc.className = "drawer-card-sub";
    desc.textContent = [ext.id, ext.location === "unpacked" ? `unpacked${ext.path ? ` · ${ext.path}` : ""}` : ext.location]
      .filter(Boolean)
      .join(" · ");
    meta.append(nm, desc);
    if (ext.service_worker) {
      const sw = document.createElement("div");
      sw.className = "drawer-card-sub";
      sw.textContent = `Service worker: ${ext.service_worker.running ? "running" : "stopped"}`;
      meta.append(sw);
    }
    for (const warning of ext.install_warnings ?? []) {
      const w = document.createElement("div");
      w.className = "drawer-card-sub";
      w.textContent = `⚠ ${warning}`;
      meta.append(w);
    }
    hdr.append(meta);

    const row = document.createElement("div");
    row.className = "drawer-row-actions";
    row.style.marginTop = "8px";
    const status = document.createElement("div");
    status.className = "drawer-status";

    row.append(
      this.drawerButton(ext.enabled ? "Enabled" : "Disabled", async () => {
        await this.postJson(`/api/extensions/${id}/${ext.enabled ? "disable" : "enable"}`, {});
        await this.refreshExtensions();
      }, ext.enabled ? "primary" : ""),
    );
    if (ext.enabled && ext.action) {
      row.append(
        this.drawerButton(ext.action.popup_url || this.isBuiltInLoopin(ext) ? "Open popup" : "Click action", () => {
          this.closeDrawer();
          void this.clickExtensionAction(ext);
        }),
        this.drawerButton(ext.action.pinned ? "Unpin" : "Pin", async () => {
          await this.postJson(`/api/extensions/${id}/pin`, { pinned: !ext.action?.pinned });
          await this.refreshExtensions();
        }),
      );
    }
    if (ext.location === "unpacked") {
      row.append(
        this.drawerButton("Reload", async () => {
          status.textContent = "Reloading…";
          const reply = await this.postJson(`/api/extensions/${id}/reload`, {});
          const updated = reply?.extension as ExtensionRecord | undefined;
          status.textContent = updated ? `Reloaded v${updated.version}` : "Reload failed";
          await this.refreshExtensions();
        }),
        this.drawerButton("Reload from folder…", () =>
          this.pickFolder((zip) => void this.uploadUnpacked(`/api/extensions/${id}/reload`, zip, status)),
        ),
      );
    }
    if (ext.enabled && ext.options_url) {
      row.append(
        this.drawerButton("Options", async () => {
          const reply = await this.postJson(`/api/extensions/${id}/options`, {});
          if (typeof reply?.tab_id === "number") this.cb.tabSelect(reply.tab_id);
          this.closeDrawer();
        }),
      );
    }
    if (ext.enabled) {
      row.append(
        this.drawerButton("Side panel", async () => {
          await this.postJson(`/api/extensions/${id}/side-panel`, { tab_id: this.actionTabId() });
          this.closeDrawer();
        }),
      );
    }
    if (ext.enabled && ext.service_worker) {
      const op = ext.service_worker.running ? "stop" : "start";
      row.append(
        this.drawerButton(ext.service_worker.running ? "Stop worker" : "Start worker", async () => {
          await this.postJson(`/api/extensions/${id}/service-worker/${op}`, {});
          await this.refreshExtensions();
        }),
      );
    }
    const logsOpen = this.openLogPanels.has(ext.id);
    row.append(
      this.drawerButton(logsOpen ? "Hide logs" : "Logs", () => {
        if (logsOpen) {
          this.openLogPanels.delete(ext.id);
          this.renderDrawerBody();
        } else {
          this.openLogPanels.add(ext.id);
          void this.loadExtensionLogs(ext.id);
        }
      }),
      this.drawerButton("Remove", async () => {
        await fetch(apiPath(`/api/extensions/${id}`), { method: "DELETE" });
        await this.refreshExtensions();
      }, "danger"),
    );

    card.append(hdr, row, status);
    if (logsOpen) {
      const pre = document.createElement("pre");
      pre.className = "ext-logs";
      const entries = (this.extensionLogs.get(ext.id) ?? []).slice(-200);
      pre.textContent = entries.length
        ? entries
            .map((e) => `[${e.source} ${e.level}] ${e.message}${e.url ? `  (${e.url}${e.line ? `:${e.line}` : ""})` : ""}`)
            .join("\n")
        : "No log entries yet.";
      card.append(pre);
      pre.scrollTop = pre.scrollHeight;
    }
    return card;
  }

  private renderPermissionsTab(body: HTMLElement): void {
    const addCard = document.createElement("div");
    addCard.className = "drawer-card";
    const title = document.createElement("div");
    title.className = "drawer-card-title";
    title.textContent = "Set Site Permission";

    const currentOrigin = (() => {
      try {
        const u = new URL(this.cb.getCurrentUrl());
        return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "";
      } catch {
        return "";
      }
    })();

    const form = document.createElement("form");
    form.className = "drawer-perm-form";
    const originInput = document.createElement("input");
    originInput.type = "text";
    originInput.className = "drawer-input";
    originInput.placeholder = "https://example.com";
    originInput.value = currentOrigin;

    const permSelect = document.createElement("select");
    permSelect.className = "drawer-select";
    for (const p of ["notifications", "geolocation", "camera", "microphone", "clipboard", "popups"]) {
      const opt = document.createElement("option");
      opt.value = p;
      opt.textContent = p;
      permSelect.append(opt);
    }

    const settingSelect = document.createElement("select");
    settingSelect.className = "drawer-select";
    for (const s of ["allow", "block", "ask", "default"]) {
      const opt = document.createElement("option");
      opt.value = s;
      opt.textContent = s;
      settingSelect.append(opt);
    }

    const saveBtn = document.createElement("button");
    saveBtn.type = "submit";
    saveBtn.className = "drawer-btn primary";
    saveBtn.textContent = "Apply";

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!originInput.value.trim()) return;
      await fetch(apiPath("/api/permissions"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          origin: originInput.value.trim(),
          permission: permSelect.value,
          setting: settingSelect.value,
        }),
      });
      await this.refreshPermissions();
    });

    form.append(originInput, permSelect, settingSelect, saveBtn);
    addCard.append(title, form);
    body.append(addCard);

    if (this.permissions.length === 0) {
      const empty = document.createElement("div");
      empty.className = "drawer-empty";
      empty.textContent = "No custom site permissions configured yet.";
      body.append(empty);
      return;
    }

    for (const entry of this.permissions) {
      const row = document.createElement("div");
      row.className = "drawer-card perm-row";
      const left = document.createElement("div");
      left.innerHTML = `<div class="drawer-card-title">${entry.origin}</div><div class="drawer-card-sub">${entry.permission}</div>`;
      const sel = document.createElement("select");
      sel.className = "drawer-select";
      for (const s of ["allow", "block", "ask", "default"]) {
        const o = document.createElement("option");
        o.value = s;
        o.textContent = s;
        o.selected = s === entry.setting;
        sel.append(o);
      }
      sel.addEventListener("change", async () => {
        await fetch(apiPath("/api/permissions"), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            origin: entry.origin,
            permission: entry.permission,
            setting: sel.value,
          }),
        });
        await this.refreshPermissions();
      });
      row.append(left, sel);
      body.append(row);
    }
  }

  private renderBrowserTab(body: HTMLElement): void {
    // Quick actions
    const actionsCard = document.createElement("div");
    actionsCard.className = "drawer-card";
    const h1 = document.createElement("div");
    h1.className = "drawer-card-title";
    h1.textContent = "Browser Controls";
    const grid = document.createElement("div");
    grid.className = "drawer-quick-grid";

    const addAction = (
      label: string,
      onClick: () => void,
      active = false,
      fullWidth = false,
    ) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `drawer-btn ${active ? "primary" : ""}`;
      if (fullWidth) {
        b.style.gridColumn = "1 / -1";
      }
      b.textContent = label;
      b.addEventListener("click", onClick);
      grid.append(b);
    };

    if (this.reachesBrowser) {
      const vp = this.cb.getViewport();
      addAction(
        `Resize to This Device (${Math.round(vp.w)}×${Math.round(vp.h)})`,
        async () => {
          await this.fitToCurrentDevice();
          this.closeDrawer();
        },
        true,
        true,
      );
    }

    // Emulation is a tab API a tab link does not reach.
    if (!this.isTabLink) addAction(
      this.mobileMode ? "Mobile Site (On)" : "Request Mobile Site",
      async () => {
        this.mobileMode = !this.mobileMode;
        const tabId = this.cb.getActiveTabId();
        await fetch(apiPath(`/api/tabs/${tabId}/emulation`), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mobile: this.mobileMode }),
        });
        this.cb.navAction(2); // reload to apply UA/viewport
        this.renderDrawerBody();
      },
      this.mobileMode,
    );

    addAction("Reload Page", () => {
      this.cb.navAction(2);
      this.closeDrawer();
    });

    addAction("Share Current Page", async () => {
      const url = this.cb.getCurrentUrl();
      const title = this.cb.getCurrentTitle();
      if (navigator.share) {
        try {
          await navigator.share({ title, url });
          return;
        } catch {
          // user cancelled
        }
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url).catch(() => {});
      }
      this.closeDrawer();
    });

    addAction("Toggle Stats HUD", () => {
      this.cb.toggleHud();
      this.closeDrawer();
    });

    const coarse = window.matchMedia?.("(pointer: coarse)").matches;
    addAction(`Report What You Just Saw (${coarse ? "three-finger tap" : "Alt+B"})`, () => {
      this.closeDrawer();
      this.cb.reportProblem();
    });

    actionsCard.append(h1, grid);
    body.append(actionsCard);

    if (!this.isTabLink) {
      const dlCard = document.createElement("div");
      dlCard.className = "drawer-card";
      const dlTitle = document.createElement("div");
      dlTitle.className = "drawer-card-title";
      dlTitle.textContent = "Downloads";
      const dlList = document.createElement("div");
      dlList.className = "drawer-downloads-list";
      const dlEmpty = document.createElement("div");
      dlEmpty.className = "drawer-card-sub";
      dlEmpty.textContent = "Loading recent downloads…";
      dlList.append(dlEmpty);
      dlCard.append(dlTitle, dlList);
      body.append(dlCard);

      void fetch(`${getBasePath()}api/downloads`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (
            data: {
              downloads?: Array<{
                download_id: string;
                filename: string;
                size_bytes: number;
              }>;
            } | null,
          ) => {
            if (!dlList.isConnected) return;
            const items = Array.isArray(data?.downloads) ? data.downloads : [];
            dlList.replaceChildren();
            if (items.length === 0) {
              const empty = document.createElement("div");
              empty.className = "drawer-card-sub";
              empty.textContent = "Files you download in Browsish appear here to save to your browser.";
              dlList.append(empty);
              return;
            }
            for (const item of items.slice(0, 20)) {
              const row = document.createElement("div");
              row.className = "download-row";
              const info = document.createElement("div");
              info.className = "download-row-info";
              const nameEl = document.createElement("div");
              nameEl.className = "download-row-name";
              nameEl.textContent = item.filename || "download.bin";
              nameEl.title = item.filename || "download.bin";
              const sizeEl = document.createElement("div");
              sizeEl.className = "download-row-size";
              const sz = Number(item.size_bytes) || 0;
              sizeEl.textContent =
                sz < 1024
                  ? `${sz} B`
                  : sz < 1024 * 1024
                    ? `${(sz / 1024).toFixed(1)} KB`
                    : `${(sz / (1024 * 1024)).toFixed(1)} MB`;
              info.append(nameEl, sizeEl);
              const saveLink = document.createElement("a");
              saveLink.className = "drawer-btn";
              saveLink.href = `${getBasePath()}api/downloads/${encodeURIComponent(item.download_id)}`;
              saveLink.download = item.filename || "download.bin";
              saveLink.textContent = "Save";
              row.append(info, saveLink);
              dlList.append(row);
            }
          },
        )
        .catch(() => {
          if (!dlList.isConnected) return;
          dlEmpty.textContent = "No recent downloads.";
        });
    }

    // Real Chrome internal pages (Milestone 1!)
    const chromeCard = document.createElement("div");
    chromeCard.className = "drawer-card";
    const h2 = document.createElement("div");
    h2.className = "drawer-card-title";
    h2.textContent = "Chrome Pages & Settings";
    const cGrid = document.createElement("div");
    cGrid.className = "drawer-quick-grid";

    const pages: Array<[string, string]> = [
      ["⚙ Settings", "chrome://settings"],
      ["🧩 Extensions", "chrome://extensions"],
      ["★ Bookmarks", "chrome://bookmarks"],
      ["🕘 History", "chrome://history"],
      ["⬇ Downloads", "chrome://downloads"],
      ["⚑ Flags", "chrome://flags"],
    ];
    for (const [label, url] of pages) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "drawer-btn";
      b.textContent = label;
      b.addEventListener("click", () => {
        this.cb.tabCreate(url);
        this.closeDrawer();
      });
      cGrid.append(b);
    }
    chromeCard.append(h2, cGrid);
    // The browser's own pages are browser-wide; a tab link's server refuses them anyway.
    if (!this.isTabLink) body.append(chromeCard);

    // iOS Home Screen Install Guide
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as unknown as { standalone?: boolean }).standalone === true;
    if (!isStandalone && !this.isTabLink) {
      const pwaCard = document.createElement("div");
      pwaCard.className = "drawer-card";
      pwaCard.innerHTML =
        `<div class="drawer-card-title">Install on iOS Home Screen</div>` +
        `<div class="drawer-card-sub">Open this read-write link in Safari, tap the <strong>Share</strong> button, and choose <strong>Add to Home Screen</strong> for a full-screen standalone browser app with local CanvasKit caching & Lock Screen push notifications.</div>`;
      body.append(pwaCard);
    }
  }

  private syncMobileUrlClearButton(): void {
    if (!this.mobileUrlClear || !this.mobileUrlInput) return;
    this.mobileUrlClear.classList.toggle("hidden", this.mobileUrlInput.value.length === 0);
  }

  private openMobileUrlEditor(): void {
    if (
      this.isReadOnly ||
      document.body.classList.contains("browsish-sitelocked") ||
      Boolean(document.body.dataset.linkSite) ||
      !this.mobileBar ||
      !this.mobileUrlInput
    ) {
      return;
    }
    const cur = this.cb.getPendingAddress?.() ?? this.cb.getCurrentUrl();
    this.mobileUrlInput.value = cur && cur !== "about:blank" ? cur : "";
    this.syncMobileUrlClearButton();
    this.mobileBar.classList.add("editing");
    // Focus + select synchronously inside the tap gesture so iOS raises the keyboard immediately.
    this.mobileUrlInput.focus();
    try {
      this.mobileUrlInput.setSelectionRange(0, this.mobileUrlInput.value.length);
    } catch {
      this.mobileUrlInput.select();
    }
  }

  private closeMobileUrlEditor(shouldBlur = true): void {
    this.mobileBar?.classList.remove("editing");
    if (shouldBlur) {
      this.mobileUrlInput?.blur();
    }
  }

  private submitMobileUrl(): void {
    const entered = this.mobileUrlInput?.value.trim() ?? "";
    this.closeMobileUrlEditor();
    if (!entered) return;
    const target =
      entered.includes("://") ||
      entered.startsWith("about:") ||
      entered.startsWith("chrome:")
        ? entered
        : /^[^\s]+\.[^\s]+$/.test(entered)
          ? `https://${entered}`
          : `https://www.google.com/search?q=${encodeURIComponent(entered)}`;
    this.cb.navigate(target);
  }

  private openTabSheet(): void {
    this.tabSheetOpen = true;
    this.tabSheetBackdrop?.classList.add("open");
    this.renderTabSheet(this.cb.getTabs(), this.cb.getActiveTabId());
  }

  private closeTabSheet(): void {
    this.tabSheetOpen = false;
    this.tabSheetBackdrop?.classList.remove("open");
  }

  private renderTabSheet(tabs: TabInfo[], activeTabId: number): void {
    const grid = this.tabSheetGrid;
    if (!grid) return;
    grid.innerHTML = "";
    for (const tab of tabs) {
      const card = document.createElement("div");
      card.className = `tab-sheet-card${tab.tabId === activeTabId ? " active" : ""}`;
      card.addEventListener("click", () => {
        this.cb.tabSelect(tab.tabId);
        this.closeTabSheet();
      });

      const hdr = document.createElement("div");
      hdr.className = "tab-sheet-card-hdr";
      const left = document.createElement("div");
      left.className = "tab-sheet-card-left";
      const iconSlot = document.createElement("span");
      iconSlot.className = "tab-icon-slot";
      iconSlot.appendChild(createTabIconElement(tab.isLoading, tab.faviconUrl));
      const title = document.createElement("span");
      title.className = "tab-sheet-card-title";
      title.textContent = tab.title || displayHost(tab.url);
      left.append(iconSlot, title);

      const close = document.createElement("button");
      close.type = "button";
      close.className = "tab-sheet-card-close";
      close.textContent = "×";
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        this.cb.tabClose(tab.tabId);
      });
      hdr.append(left, close);

      const urlEl = document.createElement("div");
      urlEl.className = "tab-sheet-card-url";
      urlEl.textContent = tab.url || "about:blank";

      card.append(hdr, urlEl);
      grid.append(card);
    }
  }
}
