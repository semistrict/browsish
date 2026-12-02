import type { TabInfo } from "./bvs/types";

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

export interface ExtensionRecord {
  id: string;
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  is_component?: boolean;
  icon_data_url?: string;
  options_url?: string;
  has_action?: boolean;
  popup_url?: string;
  badge_text?: string;
}

export interface PermissionEntry {
  origin: string;
  permission: string;
  setting: string;
}

export interface ChromeUiCallbacks {
  getActiveTabId: () => number;
  getTabs: () => TabInfo[];
  getCurrentUrl: () => string;
  getCurrentTitle: () => string;
  navigate: (url: string) => void;
  navAction: (action: 0 | 1 | 2) => void;
  tabCreate: (url?: string) => void;
  tabSelect: (tabId: number) => void;
  tabClose: (tabId: number) => void;
  focusUrlBar: () => void;
  toggleHud: () => void;
  getViewport: () => { w: number; h: number; dpr: number };
  applyLocalResize: () => { w: number; h: number; dpr: number };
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

export class ChromeUiController {
  private cb: ChromeUiCallbacks;
  private isReadOnly = false;
  private fullChrome = false;
  private mobileMode = false;
  private ownsColorScheme = false;
  private colorSchemeListenerBound = false;
  private wasConnected = false;
  private eventsWs: WebSocket | null = null;
  private eventsReconnectTimer: number | null = null;
  private pendingPrompts: PromptRecord[] = [];
  private notifications: NotificationRecord[] = [];
  private unreadCount = 0;
  private extensions: ExtensionRecord[] = [];
  private permissions: PermissionEntry[] = [];
  private drawerTab: "inbox" | "extensions" | "permissions" | "browser" = "inbox";
  private drawerOpen = false;
  private tabSheetOpen = false;
  private toastTimer: number | null = null;
  private pushSupported = false;
  private pushSubscribed = false;
  private activePopupTabId: number | null = null;
  private previousTabBeforePopup: number | null = null;

  // DOM elements
  private promptBar: HTMLElement | null;
  private jsDialogBackdrop: HTMLElement | null;
  private notifToast: HTMLElement | null;
  private extStrip: HTMLElement | null;
  private btnInbox: HTMLButtonElement | null;
  private inboxBadge: HTMLElement | null;
  private btnExtensions: HTMLButtonElement | null;
  private btnMenu: HTMLButtonElement | null;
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
  private wakeOverlay: HTMLElement | null;
  private popupBanner: HTMLElement | null;

  constructor(cb: ChromeUiCallbacks, bareMode: boolean) {
    this.cb = cb;
    this.isReadOnly = document.body.classList.contains("browsish-readonly");

    this.promptBar = document.getElementById("prompt-bar");
    this.jsDialogBackdrop = document.getElementById("js-dialog-backdrop");
    this.notifToast = document.getElementById("notif-toast");
    this.extStrip = document.getElementById("ext-strip");
    this.btnInbox = document.getElementById("btn-inbox") as HTMLButtonElement | null;
    this.inboxBadge = document.getElementById("inbox-badge");
    this.btnExtensions = document.getElementById("btn-extensions") as HTMLButtonElement | null;
    this.btnMenu = document.getElementById("btn-menu") as HTMLButtonElement | null;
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
    this.wakeOverlay = document.getElementById("wake-overlay");
    this.popupBanner = document.getElementById("ext-popup-banner");

    if (bareMode) return;

    this.bindUiHandlers();
    this.setupVisualViewport();
    this.setupServiceWorkerAndPush();
    void this.initBackendState();
  }

  private bindUiHandlers(): void {
    const btnFit = document.getElementById("btn-fit-device");
    btnFit?.addEventListener("click", async () => {
      await this.fitToCurrentDevice();
      btnFit.style.borderColor = "#38bdf8";
      btnFit.style.color = "#38bdf8";
      window.setTimeout(() => {
        btnFit.style.borderColor = "";
        btnFit.style.color = "";
      }, 650);
    });
    this.btnInbox?.addEventListener("click", () => this.openDrawer("inbox"));
    this.btnExtensions?.addEventListener("click", () => this.openDrawer("extensions"));
    this.btnMenu?.addEventListener("click", () => this.openDrawer("browser"));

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
    document.getElementById("m-btn-menu")?.addEventListener("click", () => {
      this.openDrawer(this.unreadCount > 0 ? "inbox" : "browser");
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

    // Extension popup return bar
    document.getElementById("ext-popup-close")?.addEventListener("click", () => {
      this.closeExtensionPopup();
    });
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
    // Register scoped SW when served under /i/<token>/ (Cloudflare PWA) or if /sw.js exists.
    if (basePath.startsWith("/i/")) {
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

  private async initBackendState(): Promise<void> {
    // Re-check read-only class in case injected script ran after DOMContentLoaded.
    this.isReadOnly = document.body.classList.contains("browsish-readonly");
    try {
      const res = await fetch(apiPath("/api/capabilities"));
      if (res.ok) {
        const caps = (await res.json()) as {
          full_chrome?: boolean;
          unread_notifications?: number;
        };
        this.fullChrome = Boolean(caps.full_chrome);
        if (typeof caps.unread_notifications === "number") {
          this.unreadCount = caps.unread_notifications;
          this.updateBadges();
        }
      }
    } catch {
      // ignore
    }
    if (!this.isReadOnly) {
      this.connectEventsWs();
      void this.refreshExtensions();
      this.setupColorSchemePropagation();
    }
  }

  private setupColorSchemePropagation(): void {
    if (this.isReadOnly || typeof window.matchMedia !== "function") return;
    void this.syncColorScheme(true);
    if (!this.colorSchemeListenerBound) {
      this.colorSchemeListenerBound = true;
      const mql = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => {
        if (!this.isReadOnly && this.ownsColorScheme) {
          void this.syncColorScheme(false);
        }
      };
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange);
      }
    }
  }

  private async syncColorScheme(initial: boolean): Promise<void> {
    if (this.isReadOnly || typeof window.matchMedia !== "function") return;
    const scheme = window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
    try {
      const res = await fetch(apiPath("/api/theme"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ color_scheme: scheme, initial }),
      });
      if (res.ok && initial) {
        const data = (await res.json()) as { applied?: boolean };
        if (data.applied) {
          this.ownsColorScheme = true;
        }
      }
    } catch {
      // ignore if server is still waking up
    }
  }

  public async fitToCurrentDevice(): Promise<void> {
    if (this.isReadOnly) return;
    const vp = this.cb.applyLocalResize();
    const scheme =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
    this.ownsColorScheme = true;
    try {
      await fetch(apiPath("/api/viewport"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          width: vp.w,
          height: vp.h,
          dpr: vp.dpr,
          color_scheme: scheme,
        }),
      });
    } catch {
      // ignore transient network failure; WS ViewportResize already sent
    }
  }

  private connectEventsWs(): void {
    if (this.isReadOnly) return;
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
      ws.addEventListener("close", () => {
        this.eventsWs = null;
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
        if (Array.isArray(ev.notifications)) {
          this.notifications = ev.notifications as NotificationRecord[];
        }
        if (typeof ev.unread_count === "number") {
          this.unreadCount = ev.unread_count;
        }
        this.renderPrompts();
        this.updateBadges();
        if (this.drawerOpen) this.renderDrawerBody();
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
      case "extensions.changed": {
        void this.refreshExtensions();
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
    if (justConnected && !this.isReadOnly) {
      this.setupColorSchemePropagation();
    }
    if (!this.wakeOverlay) return;
    if (connected) {
      this.wakeOverlay.classList.remove("open");
    } else if (!this.isReadOnly && (label.includes("reconnect") || label.includes("waking"))) {
      const msgEl = this.wakeOverlay.querySelector(".wake-msg");
      if (msgEl) msgEl.textContent = label.includes("reconnect") ? "Waking your cloud browser…" : label;
      this.wakeOverlay.classList.add("open");
    }
  }

  public onMetaUpdate(
    url: string,
    title: string,
    canGoBack: boolean,
    canGoForward: boolean,
  ): void {
    if (this.mobileUrlLabel) {
      this.mobileUrlLabel.textContent = displayHost(url);
      this.mobileUrlLabel.title = title || url;
    }
    if (this.mobileBackBtn) this.mobileBackBtn.disabled = !canGoBack;
    if (this.mobileFwdBtn) this.mobileFwdBtn.disabled = !canGoForward;
  }

  public onTabsUpdate(tabs: TabInfo[], activeTabId: number): void {
    if (this.mobileTabCount) {
      this.mobileTabCount.textContent = String(Math.max(1, tabs.length));
    }
    if (this.tabSheetOpen) {
      this.renderTabSheet(tabs, activeTabId);
    }
    if (this.activePopupTabId !== null && activeTabId !== this.activePopupTabId) {
      // User switched away from popup tab; hide banner cleanly.
      this.popupBanner?.classList.remove("open");
    }
  }

  private updateBadges(): void {
    if (this.inboxBadge) {
      this.inboxBadge.textContent = this.unreadCount > 99 ? "99+" : String(this.unreadCount);
      this.inboxBadge.classList.toggle("visible", this.unreadCount > 0);
    }
    if (this.mobileInboxDot) {
      this.mobileInboxDot.classList.toggle("visible", this.unreadCount > 0);
    }
  }

  private renderPrompts(): void {
    // 1. Permission prompts -> inline top banner
    const permPrompt = this.pendingPrompts.find((p) => p.kind === "permission");
    if (this.promptBar) {
      if (!permPrompt) {
        this.promptBar.classList.remove("open");
        this.promptBar.innerHTML = "";
      } else {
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
    if (!this.notifToast) return;
    this.notifToast.innerHTML = "";

    const bodyWrap = document.createElement("div");
    bodyWrap.className = "notif-toast-body";
    bodyWrap.addEventListener("click", () => {
      this.notifToast?.classList.remove("open");
      void fetch(apiPath(`/api/notifications/${encodeURIComponent(n.id)}/click`), {
        method: "POST",
      });
    });

    const originEl = document.createElement("div");
    originEl.className = "notif-toast-origin";
    originEl.textContent = displayHost(n.origin);

    const titleEl = document.createElement("div");
    titleEl.className = "notif-toast-title";
    titleEl.textContent = n.title || "Notification";

    const textEl = document.createElement("div");
    textEl.className = "notif-toast-msg";
    textEl.textContent = n.body;

    bodyWrap.append(originEl, titleEl, textEl);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "notif-toast-close";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.notifToast?.classList.remove("open");
      void fetch(apiPath(`/api/notifications/${encodeURIComponent(n.id)}/dismiss`), {
        method: "POST",
      });
    });

    this.notifToast.append(bodyWrap, closeBtn);
    this.notifToast.classList.add("open");
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.notifToast?.classList.remove("open");
    }, 6500);
  }

  public async refreshExtensions(): Promise<void> {
    if (this.isReadOnly) return;
    try {
      const res = await fetch(apiPath("/api/extensions"));
      if (!res.ok) return;
      const data = (await res.json()) as { extensions?: ExtensionRecord[] };
      this.extensions = Array.isArray(data.extensions) ? data.extensions : [];
      this.renderExtensionStrip();
      if (this.drawerOpen && this.drawerTab === "extensions") {
        this.renderDrawerBody();
      }
    } catch {
      // ignore
    }
  }

  private renderExtensionStrip(): void {
    if (!this.extStrip) return;
    this.extStrip.innerHTML = "";
    const enabled = this.extensions.filter((e) => e.enabled && !e.is_component);
    for (const ext of enabled.slice(0, 6)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ext-toolbar-btn";
      btn.title = `${ext.name}${ext.badge_text ? ` (${ext.badge_text})` : ""}`;
      if (ext.icon_data_url) {
        const img = document.createElement("img");
        img.src = ext.icon_data_url;
        img.alt = ext.name;
        btn.append(img);
      } else {
        const span = document.createElement("span");
        span.textContent = (ext.name[0] || "E").toUpperCase();
        btn.append(span);
      }
      if (ext.badge_text) {
        const badge = document.createElement("span");
        badge.className = "ext-badge";
        badge.textContent = ext.badge_text.slice(0, 4);
        btn.append(badge);
      }
      btn.addEventListener("click", () => void this.triggerExtensionAction(ext));
      this.extStrip.append(btn);
    }
  }

  private async triggerExtensionAction(ext: ExtensionRecord): Promise<void> {
    try {
      const res = await fetch(
        apiPath(`/api/extensions/${encodeURIComponent(ext.id)}/action`),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tab_id: this.cb.getActiveTabId() }),
        },
      );
      if (!res.ok) return;
      const data = (await res.json()) as { popup_url?: string };
      if (data.popup_url) {
        this.openExtensionPopup(ext.name, data.popup_url);
      }
    } catch {
      // ignore
    }
  }

  private async openExtensionPopup(extName: string, popupUrl: string): Promise<void> {
    this.previousTabBeforePopup = this.cb.getActiveTabId();
    try {
      const res = await fetch(apiPath("/api/tabs"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: popupUrl }),
      });
      if (!res.ok) return;
      const created = (await res.json()) as { tab_id?: number };
      if (typeof created.tab_id === "number") {
        this.activePopupTabId = created.tab_id;
        this.cb.tabSelect(created.tab_id);
        if (this.popupBanner) {
          const nameEl = document.getElementById("ext-popup-name");
          if (nameEl) nameEl.textContent = `${extName} popup`;
          this.popupBanner.classList.add("open");
        }
      }
    } catch {
      // ignore
    }
  }

  private closeExtensionPopup(): void {
    this.popupBanner?.classList.remove("open");
    const popupId = this.activePopupTabId;
    const prevId = this.previousTabBeforePopup;
    this.activePopupTabId = null;
    this.previousTabBeforePopup = null;
    if (popupId !== null) {
      this.cb.tabClose(popupId);
    }
    if (prevId !== null && prevId !== popupId) {
      this.cb.tabSelect(prevId);
    }
  }

  private async refreshPermissions(): Promise<void> {
    if (this.isReadOnly) return;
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
    if (this.isReadOnly) return;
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
    const installCard = document.createElement("div");
    installCard.className = "drawer-card";

    const title = document.createElement("div");
    title.className = "drawer-card-title";
    title.textContent = "Install Chrome Extension";

    const sub = document.createElement("div");
    sub.className = "drawer-card-sub";
    sub.textContent =
      "Paste a Chrome Web Store URL or 32-character extension ID, or upload a .crx file.";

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
      try {
        const res = await fetch(apiPath("/api/extensions/install"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ store_id_or_url: val }),
        });
        const data = (await res.json()) as { ok?: boolean; error?: string; extension?: { name?: string } };
        if (!res.ok || data.error) {
          status.textContent = data.error || "Install failed";
        } else {
          status.textContent = `Installed ${data.extension?.name || "extension"}!`;
          input.value = "";
          await this.refreshExtensions();
        }
      } catch (err) {
        status.textContent = String(err);
      } finally {
        installBtn.disabled = false;
      }
    });

    form.append(input, installBtn);

    const crxRow = document.createElement("div");
    crxRow.className = "drawer-row-actions";
    crxRow.style.marginTop = "8px";

    const crxBtn = document.createElement("button");
    crxBtn.type = "button";
    crxBtn.className = "drawer-btn";
    crxBtn.textContent = "Upload .crx file";
    crxBtn.addEventListener("click", () => {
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
        const res = await fetch(apiPath("/api/extensions/install"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filename: file.name, crx_base64: btoa(bin) }),
        });
        const data = (await res.json()) as { error?: string };
        status.textContent = res.ok && !data.error ? `Installed ${file.name}!` : data.error || "Failed";
        await this.refreshExtensions();
      });
      f.click();
    });

    const openChromeExt = document.createElement("button");
    openChromeExt.type = "button";
    openChromeExt.className = "drawer-btn";
    openChromeExt.textContent = "Open chrome://extensions";
    openChromeExt.addEventListener("click", () => {
      this.cb.tabCreate("chrome://extensions");
      this.closeDrawer();
    });

    crxRow.append(crxBtn, openChromeExt);
    installCard.append(title, sub, form, crxRow, status);
    body.append(installCard);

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
      const card = document.createElement("div");
      card.className = "drawer-card ext-card";

      const hdr = document.createElement("div");
      hdr.className = "ext-card-hdr";
      if (ext.icon_data_url) {
        const img = document.createElement("img");
        img.className = "ext-card-icon";
        img.src = ext.icon_data_url;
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
      desc.textContent = ext.description || ext.id;
      meta.append(nm, desc);
      hdr.append(meta);

      const row = document.createElement("div");
      row.className = "drawer-row-actions";
      row.style.marginTop = "8px";

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = `drawer-btn ${ext.enabled ? "primary" : ""}`;
      toggleBtn.textContent = ext.enabled ? "Enabled" : "Disabled";
      toggleBtn.addEventListener("click", async () => {
        const endpoint = ext.enabled ? "disable" : "enable";
        await fetch(
          apiPath(`/api/extensions/${encodeURIComponent(ext.id)}/${endpoint}`),
          { method: "POST" },
        );
        await this.refreshExtensions();
      });
      row.append(toggleBtn);

      if (ext.enabled && ext.has_action) {
        const actBtn = document.createElement("button");
        actBtn.type = "button";
        actBtn.className = "drawer-btn";
        actBtn.textContent = ext.popup_url ? "Open Popup" : "Run Action";
        actBtn.addEventListener("click", () => {
          this.closeDrawer();
          void this.triggerExtensionAction(ext);
        });
        row.append(actBtn);
      }

      if (ext.options_url) {
        const optBtn = document.createElement("button");
        optBtn.type = "button";
        optBtn.className = "drawer-btn";
        optBtn.textContent = "Options";
        optBtn.addEventListener("click", () => {
          this.cb.tabCreate(ext.options_url!);
          this.closeDrawer();
        });
        row.append(optBtn);
      }

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "drawer-btn danger";
      rmBtn.textContent = "Remove";
      rmBtn.addEventListener("click", async () => {
        await fetch(apiPath(`/api/extensions/${encodeURIComponent(ext.id)}`), {
          method: "DELETE",
        });
        await this.refreshExtensions();
      });
      row.append(rmBtn);

      card.append(hdr, row);
      body.append(card);
    }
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

    if (!this.isReadOnly) {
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

    addAction(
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

    actionsCard.append(h1, grid);
    body.append(actionsCard);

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
    body.append(chromeCard);

    // iOS Home Screen Install Guide
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as unknown as { standalone?: boolean }).standalone === true;
    if (!isStandalone) {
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
    if (this.isReadOnly || !this.mobileBar || !this.mobileUrlInput) return;
    const cur = this.cb.getCurrentUrl();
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
      const title = document.createElement("span");
      title.className = "tab-sheet-card-title";
      title.textContent = tab.title || displayHost(tab.url);

      const close = document.createElement("button");
      close.type = "button";
      close.className = "tab-sheet-card-close";
      close.textContent = "×";
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        this.cb.tabClose(tab.tabId);
      });
      hdr.append(title, close);

      const urlEl = document.createElement("div");
      urlEl.className = "tab-sheet-card-url";
      urlEl.textContent = tab.url || "about:blank";

      card.append(hdr, urlEl);
      grid.append(card);
    }
  }
}
