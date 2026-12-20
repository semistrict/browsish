// BrowsishKitesurf: Cloudflare Durable Object browser runtime powered by our stripped
// Kitesurf fork + Cloudflare Dynamic Workers, speaking BVS v1 natively over WebSocket.

import { DurableObject } from "cloudflare:workers";
import {
  BrowserSession,
  DEFAULT_FONT_PROFILE,
  clampViewport,
  closeTargetInternal,
  createPageTarget,
  dispatch,
  ensureBrowserTarget,
  getFontBytes,
  getImageBytes,
  inflateFontToSfnt,
  parseConnectionParams,
  stubQueryDom,
  type CdpRequest,
  type DispatchCtx,
  type SessionContext,
  type TargetState,
} from "@kitesurf/engine/embed";
import {
  BvsImageEncoding,
  decodeClientMessage,
  encodeAccessibilityTree,
  encodeDefineFont,
  encodeDefineImage,
  encodeHelloAck,
  encodePageMeta,
  encodeTabList,
  packU64Set,
  parseBvsFramePacket,
  sniffImageEncoding,
  type BvsAxNode,
  type BvsTabEntry,
  type ClientMessage,
  type ParsedBvsFontDesc,
  type ParsedBvsImageDesc,
} from "@browsish/control-plane/bvs_wire";
import { TailnetEgressManager } from "./tailnet_egress.ts";
import type { BrowsishUser } from "./user_account.ts";

export interface DoEnv {
  BROWSISH_DO: DurableObjectNamespace<BrowsishKitesurf>;
  BROWSISH_USERS?: DurableObjectNamespace<BrowsishUser>;
  LOADER: WorkerLoader;
  FONT_ASSETS: Fetcher;
  BROWSISH_DEFAULT_URL?: string;
  KITESURF_ALLOW_PRIVATE_NETWORK?: string;
}

interface ViewerState {
  ws: WebSocket;
  knownFonts: Set<bigint>;
  knownImages: Set<bigint>;
  knownDls: Set<bigint>;
  lastFrameSeq: bigint;
  lastAckInputSeq: bigint;
  queue: Promise<void>;
}

interface TabState {
  tabId: number;
  targetId: string;
  url: string;
  title: string;
  isLoading: boolean;
  lastDlId: bigint;
  lastScrollX: number;
  lastScrollY: number;
  navigating: boolean;
  navSeq: number;
  renderedNavSeq: number;
}

const DEFAULT_VIEWPORT_W = 1280;
const DEFAULT_VIEWPORT_H = 800;
const FRAME_DEBOUNCE_MS = 16;
const ASSETS_ORIGIN = "https://kitesurf.invalid";

function bvsModifiersToCdp(bvsMods: number): number {
  let cdp = 0;
  if (bvsMods & 4) cdp |= 1; // Alt
  if (bvsMods & 2) cdp |= 2; // Ctrl
  if (bvsMods & 8) cdp |= 4; // Meta
  if (bvsMods & 1) cdp |= 8; // Shift
  return cdp;
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "about:blank";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  if (trimmed.includes(" ") || !trimmed.includes(".")) {
    return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
  }
  return `https://${trimmed}`;
}

function cdpMouseButton(btn: number): "none" | "left" | "middle" | "right" {
  if (btn === 0) return "left";
  if (btn === 1) return "middle";
  if (btn === 2) return "right";
  return "none";
}

function isWoff(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  return (
    bytes[0] === 0x77 && // 'w'
    bytes[1] === 0x4f && // 'O'
    bytes[2] === 0x46 && // 'F'
    (bytes[3] === 0x32 || bytes[3] === 0x46) // '2' or 'F'
  );
}

export class BrowsishKitesurf extends DurableObject<DoEnv> {
  private readonly viewers = new Set<ViewerState>();
  private readonly tabs = new Map<number, TabState>();
  private readonly assetFontCache = new Map<string, Uint8Array>();
  private readonly resolvedFontCache = new Map<bigint, Uint8Array>();
  private session: BrowserSession | null = null;
  private dispatchCtx: DispatchCtx | null = null;
  private activeTabId = 0;
  private nextTabId = 1;
  private viewportW = DEFAULT_VIEWPORT_W;
  private viewportH = DEFAULT_VIEWPORT_H;
  private dpr = 1;
  private frameSeq = 0n;
  private ackInputSeq = 0n;
  private treeSeq = 0n;
  private nextCdpId = 1;
  private frameTimer: ReturnType<typeof setTimeout> | null = null;
  private frameInFlight = false;
  private framePending = false;
  private a11yTimer: ReturnType<typeof setTimeout> | null = null;
  private a11yInFlight = false;
  private a11yPending = false;
  private lastA11yFrame: Uint8Array | null = null;
  private lastCursorFrame: Uint8Array | null = null;
  private pendingMove: {
    x: number;
    y: number;
    modifiers: number;
    buttons: number;
  } | null = null;
  private moveInFlight = false;
  private pendingScroll: {
    seq: bigint;
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
  } | null = null;
  private scrollInFlight = false;
  private initialized = false;
  private bootPromise: Promise<void> | null = null;
  private ownerSub = "";
  private sessionName = "default";
  private readonly tailnetEgress: TailnetEgressManager;

  constructor(ctx: DurableObjectState, env: DoEnv) {
    super(ctx, env);
    this.initSchema();
    this.ownerSub = this.readMeta("owner_sub") ?? "";
    this.sessionName = this.readMeta("session_name") ?? "default";
    this.tailnetEgress = new TailnetEgressManager({
      hostnameSeed: this.ctx.id.toString().slice(0, 12),
      getAccountConfig: async () => {
        if (!this.ownerSub || this.ownerSub === "local-dev" || !this.env.BROWSISH_USERS) {
          return null;
        }
        return this.env.BROWSISH_USERS.getByName(this.ownerSub).getTailscaleInternalConfig();
      },
      onTailnetDiscovered: (info) => {
        if (!this.ownerSub || this.ownerSub === "local-dev" || !this.env.BROWSISH_USERS) {
          return;
        }
        this.ctx.waitUntil(
          this.env.BROWSISH_USERS.getByName(this.ownerSub)
            .updateCachedTailscaleInfo({
              tailnetName: info.tailnetName,
              exitNodes: info.exitNodes,
            })
            .catch(() => {}),
        );
      },
      readMeta: (key) => this.readMeta(key),
      writeMeta: (key, value) => this.writeMeta(key, value),
      waitUntil: (p) => this.ctx.waitUntil(p),
    });
  }

  private initSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tabs (
        tab_id INTEGER PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        sort_order INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS storage_state (
        key TEXT PRIMARY KEY,
        json TEXT NOT NULL
      );
    `);
  }

  private readMeta(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
      .toArray();
    return rows.length > 0 ? rows[0].value : null;
  }

  private writeMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private persistTabs(): void {
    this.ctx.storage.sql.exec("DELETE FROM tabs");
    let order = 0;
    for (const tab of this.tabs.values()) {
      this.ctx.storage.sql.exec(
        "INSERT INTO tabs (tab_id, url, title, sort_order) VALUES (?, ?, ?, ?)",
        tab.tabId,
        tab.url,
        tab.title,
        order++,
      );
    }
    this.writeMeta("active_tab_id", String(this.activeTabId));
    this.writeMeta("next_tab_id", String(this.nextTabId));
    this.writeMeta("viewport_w", String(this.viewportW));
    this.writeMeta("viewport_h", String(this.viewportH));
    this.writeMeta("dpr", String(this.dpr));
  }

  private async ensureBooted(startUrl?: string): Promise<void> {
    if (this.initialized && this.session && this.dispatchCtx) return;
    if (this.bootPromise) {
      await this.bootPromise;
      return;
    }
    this.bootPromise = this.bootInternal(startUrl).finally(() => {
      this.bootPromise = null;
    });
    await this.bootPromise;
  }

  private async bootInternal(startUrl?: string): Promise<void> {
    const savedW = Number(this.readMeta("viewport_w"));
    const savedH = Number(this.readMeta("viewport_h"));
    const savedDpr = Number(this.readMeta("dpr"));
    if (Number.isFinite(savedW) && savedW >= 100) this.viewportW = Math.round(savedW);
    if (Number.isFinite(savedH) && savedH >= 100) this.viewportH = Math.round(savedH);
    if (Number.isFinite(savedDpr) && savedDpr > 0) this.dpr = savedDpr;

    const savedNext = Number(this.readMeta("next_tab_id"));
    if (Number.isFinite(savedNext) && savedNext >= 1) this.nextTabId = Math.round(savedNext);

    const syntheticReq = new Request("https://browsish-do.internal/devtools/browser");
    const params = parseConnectionParams(syntheticReq);
    // Durable Objects can run long interactive sessions; keep Kitesurf's session wall cap high.
    params.maxSessionMs = 24 * 60 * 60 * 1000;
    params.idleMs = 24 * 60 * 60 * 1000;

    // Adapt DurableObjectState to Kitesurf's SessionContext.
    const sessionCtx: SessionContext = {
      waitUntil: (p: Promise<unknown>) => this.ctx.waitUntil(p),
      passThroughOnException: () => {},
      exports: (this.ctx as unknown as { exports: SessionContext["exports"] }).exports,
      props: (this.ctx as unknown as { props: SessionContext["props"] }).props,
    };

    const kitesurfEnv = {
      ...this.env,
      KITESURF_ENV: "production",
      KITESURF_VERSION: "browsish-do",
      KITESURF_RESOURCE_DRAIN_QUIET_TURNS: "3",
      KITESURF_NATIVE_EVAL: "",
      KITESURF_DISABLE_PARTIAL_RASTER: "",
      KITESURF_PAGE_CPU_MS_CAP: "",
      KITESURF_PAGE_WALL_MS_CAP: "",
      KITESURF_LAG_WATCHDOG: "",
      KITESURF_FONT_PROFILE: "",
      KITESURF_INSPECTOR_BASE_URL: "",
      KITESURF_INSPECTOR_FALLBACK_URL: "",
      KITESURF_ALLOW_PRIVATE_NETWORK: this.env.KITESURF_ALLOW_PRIVATE_NETWORK ?? "",
      WEB_BOT_AUTH_SIGNATURE_AGENT: "",
    };

    const session = new BrowserSession(
      syntheticReq,
      kitesurfEnv as unknown as ConstructorParameters<typeof BrowserSession>[1],
      sessionCtx,
      params,
      {
        egress: () => this.tailnetEgress,
      },
    );
    session.browser.fontProfile = DEFAULT_FONT_PROFILE;
    session.browser.onPaintDirty = (targetId) => {
      const active = this.activeTab();
      if (active && active.targetId === targetId) {
        this.scheduleFrame();
      }
    };

    const clientState = { connectionMode: "browser" as const, autoAttach: false, flatten: false };
    const dispatchCtx = session.makeCtx(clientState, async (req) =>
      dispatch(dispatchCtx, req as CdpRequest),
    );
    const baseEmit = dispatchCtx.emit;
    dispatchCtx.emit = (event) => {
      baseEmit(event);
      this.handleCdpEvent(event);
    };
    ensureBrowserTarget(dispatchCtx);

    this.session = session;
    this.dispatchCtx = dispatchCtx;

    // Restore persisted tabs or create an initial tab.
    const savedTabs = this.ctx.storage.sql
      .exec<{ tab_id: number; url: string; title: string }>(
        "SELECT tab_id, url, title FROM tabs ORDER BY sort_order ASC",
      )
      .toArray();
    const savedActive = Number(this.readMeta("active_tab_id"));

    if (savedTabs.length > 0) {
      for (const row of savedTabs) {
        const target = createPageTarget(dispatchCtx, "about:blank");
        target.viewportWidth = this.viewportW;
        target.viewportHeight = this.viewportH;
        target.deviceScaleFactor = this.dpr;
        this.tabs.set(row.tab_id, {
          tabId: row.tab_id,
          targetId: target.targetId,
          url: row.url,
          title: row.title,
          isLoading: false,
          lastDlId: 0n,
          lastScrollX: 0,
          lastScrollY: 0,
          navigating: false,
          navSeq: 0,
          renderedNavSeq: 0,
        });
      }
      this.activeTabId = this.tabs.has(savedActive)
        ? savedActive
        : savedTabs[0].tab_id;
    } else {
      const initialUrl = normalizeUrl(
        startUrl || this.env.BROWSISH_DEFAULT_URL || "https://example.com",
      );
      await this.createTabInternal(initialUrl, false);
    }

    this.initialized = true;
    this.tailnetEgress.warmUp();

    const active = this.activeTab();
    if (active && startUrl) {
      active.url = normalizeUrl(startUrl);
      this.persistTabs();
    }
    if (active && active.url && active.url !== "about:blank") {
      this.ctx.waitUntil(this.navigateTab(active, active.url));
    }
  }

  private activeTab(): TabState | null {
    return this.tabs.get(this.activeTabId) ?? null;
  }

  private targetOf(tab: TabState): TargetState | null {
    return this.session?.browser.targets.get(tab.targetId) ?? null;
  }

  private async sendCdp(
    target: TargetState | null,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    if (!this.dispatchCtx) throw new Error("Kitesurf session not initialized");
    let sessionId: string | undefined;
    if (target) {
      const first = target.sessions.values().next();
      if (!first.done) {
        sessionId = first.value;
      } else {
        const attachRes = await dispatch(this.dispatchCtx, {
          id: this.nextCdpId++,
          method: "Target.attachToTarget",
          params: { targetId: target.targetId, flatten: true },
        } as CdpRequest);
        if ("result" in attachRes && attachRes.result && typeof attachRes.result === "object") {
          sessionId = (attachRes.result as { sessionId?: string }).sessionId;
        }
      }
    }
    const res = await dispatch(this.dispatchCtx, {
      id: this.nextCdpId++,
      method,
      params,
      sessionId,
    } as CdpRequest);
    if ("error" in res) {
      throw new Error(`CDP ${method}: ${res.error.message}`);
    }
    return res.result;
  }

  private async createTabInternal(url: string, navigateNow: boolean): Promise<TabState> {
    if (!this.dispatchCtx) throw new Error("session not booted");
    const target = createPageTarget(this.dispatchCtx, "about:blank");
    target.viewportWidth = this.viewportW;
    target.viewportHeight = this.viewportH;
    target.deviceScaleFactor = this.dpr;
    const tabId = this.nextTabId++;
    const tab: TabState = {
      tabId,
      targetId: target.targetId,
      url,
      title: url,
      isLoading: navigateNow && url !== "about:blank",
      lastDlId: 0n,
      lastScrollX: 0,
      lastScrollY: 0,
      navigating: false,
      navSeq: 0,
      renderedNavSeq: 0,
    };
    this.tabs.set(tabId, tab);
    this.activeTabId = tabId;
    this.persistTabs();
    this.broadcastTabList();
    if (navigateNow && url && url !== "about:blank") {
      await this.navigateTab(tab, url);
    }
    return tab;
  }

  private async navigateTab(tab: TabState, rawUrl: string): Promise<void> {
    const target = this.targetOf(tab);
    if (!target) return;
    const url = normalizeUrl(rawUrl);
    const mySeq = ++tab.navSeq;
    tab.url = url;
    tab.isLoading = true;
    tab.navigating = true;
    tab.lastDlId = 0n;
    this.persistTabs();
    this.broadcastTabList();
    this.broadcastPageMeta(tab);

    try {
      await this.sendCdp(target, "Page.navigate", { url });
      if (tab.navSeq !== mySeq) return;
      tab.url = target.url || url;
      tab.title = target.title || tab.url;
      // Give pending critical resources (stylesheets, web fonts, images) a short drain window
      // before the first full frame, while keeping navigation responsive.
      if (target.pageScript) {
        await stubQueryDom(target.pageScript, "awaitPendingResources", {
          timeoutMs: 2500,
          scope: { mode: "viewport" },
        }).catch(() => {});
        if (tab.navSeq !== mySeq) return;
        const state = await stubQueryDom(target.pageScript, "getPageState", {}).catch(() => null);
        if (tab.navSeq !== mySeq) return;
        if (state?.title) tab.title = state.title;
        if (state?.href) tab.url = state.href;
      }
    } catch (err) {
      console.error("[browsish-do] navigate failed:", url, err);
    } finally {
      if (tab.navSeq === mySeq) {
        tab.isLoading = false;
        tab.navigating = false;
        this.persistTabs();
        this.broadcastTabList();
        this.broadcastPageMeta(tab);
        this.scheduleFrame(true);
        this.scheduleA11y(true);
      }
    }
  }

  private broadcast(payload: Uint8Array): void {
    for (const viewer of [...this.viewers]) {
      try {
        viewer.ws.send(payload);
      } catch {
        this.viewers.delete(viewer);
      }
    }
  }

  private buildTabEntries(): BvsTabEntry[] {
    return [...this.tabs.values()].map((t) => ({
      tabId: t.tabId,
      title: t.title || t.url || "New Tab",
      url: t.url || "about:blank",
      isLoading: t.isLoading,
    }));
  }

  private broadcastTabList(): void {
    this.broadcast(encodeTabList(this.activeTabId, this.buildTabEntries()));
  }

  private broadcastPageMeta(tab: TabState): void {
    const target = this.targetOf(tab);
    const canGoBack = target ? target.navigationHistoryIndex > 0 : false;
    const canGoForward = target
      ? target.navigationHistoryIndex < target.navigationHistory.length - 1
      : false;
    this.broadcast(
      encodePageMeta({
        url: tab.url,
        title: tab.title,
        cursor: 0,
        canGoBack,
        canGoForward,
        isLoading: tab.isLoading,
      }),
    );
  }

  private handleCdpEvent(event: { method?: string; params?: Record<string, unknown> }): void {
    const method = event?.method;
    if (!method) return;
    const tab = this.activeTab();
    if (!tab) return;
    const target = this.targetOf(tab);
    if (!target) return;

    if (method === "Page.frameStartedLoading") {
      const frameId = event.params?.frameId;
      if (frameId && frameId !== target.frameId) return;
      if (!tab.isLoading) {
        tab.isLoading = true;
        this.broadcastTabList();
        this.broadcastPageMeta(tab);
      }
    } else if (method === "Page.frameNavigated") {
      const frame = event.params?.frame as { id?: string; url?: string } | undefined;
      if (frame?.id && frame.id !== target.frameId) return;
      if (frame?.url && frame.url !== tab.url) {
        tab.url = frame.url;
        this.persistTabs();
        this.broadcastTabList();
        this.broadcastPageMeta(tab);
      }
      this.scheduleFrame(true);
      this.scheduleA11y(false);
    } else if (method === "Page.navigatedWithinDocument") {
      const url = event.params?.url;
      if (typeof url === "string" && url && url !== tab.url) {
        tab.url = url;
        this.persistTabs();
        this.broadcastTabList();
        this.broadcastPageMeta(tab);
      }
      this.scheduleFrame(true);
      this.scheduleA11y(false);
    } else if (method === "Page.loadEventFired" || method === "Page.frameStoppedLoading") {
      tab.isLoading = false;
      if (target.url) tab.url = target.url;
      if (target.title) tab.title = target.title;
      this.persistTabs();
      this.broadcastTabList();
      this.broadcastPageMeta(tab);
      this.scheduleFrame(true);
      this.scheduleA11y(true);
    }
  }

  private scheduleA11y(immediate = false): void {
    if (this.viewers.size === 0) return;
    if (this.a11yInFlight) {
      this.a11yPending = true;
      return;
    }
    if (immediate) {
      if (this.a11yTimer !== null) {
        clearTimeout(this.a11yTimer);
        this.a11yTimer = null;
      }
      this.ctx.waitUntil(this.refreshAndBroadcastA11y());
      return;
    }
    if (this.a11yTimer !== null) {
      clearTimeout(this.a11yTimer);
    }
    this.a11yTimer = setTimeout(() => {
      this.a11yTimer = null;
      this.ctx.waitUntil(this.refreshAndBroadcastA11y());
    }, 300);
  }

  private async refreshAndBroadcastA11y(): Promise<void> {
    if (this.a11yInFlight) {
      this.a11yPending = true;
      return;
    }
    if (this.viewers.size === 0) return;
    const tab = this.activeTab();
    const target = tab ? this.targetOf(tab) : null;
    const ps = target?.pageScript;
    if (!tab || !target || !ps) return;

    this.a11yInFlight = true;
    try {
      this.treeSeq += 1n;
      const reply = await stubQueryDom(ps, "bvsAccessibilityTree", {
        treeSeq: Number(this.treeSeq),
      }).catch(() => null);
      if (reply?.frame && reply.frame.byteLength > 0) {
        this.lastA11yFrame = reply.frame;
        this.broadcast(reply.frame);
      }
    } finally {
      this.a11yInFlight = false;
      if (this.a11yPending) {
        this.a11yPending = false;
        this.scheduleA11y(false);
      }
    }
  }

  private pumpPendingMove(): void {
    if (this.moveInFlight || !this.pendingMove) return;
    const tab = this.activeTab();
    const target = tab ? this.targetOf(tab) : null;
    if (!target) {
      this.pendingMove = null;
      return;
    }
    const move = this.pendingMove;
    this.pendingMove = null;
    this.moveInFlight = true;
    this.ctx.waitUntil(
      this.sendCdp(target, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: move.x,
        y: move.y,
        modifiers: move.modifiers,
        buttons: move.buttons,
      })
        .catch(() => {})
        .finally(() => {
          this.moveInFlight = false;
          if (this.pendingMove) {
            this.pumpPendingMove();
          }
        }),
    );
  }

  private pumpPendingScroll(): void {
    if (this.scrollInFlight || !this.pendingScroll) return;
    const tab = this.activeTab();
    const target = tab ? this.targetOf(tab) : null;
    if (!target) {
      this.pendingScroll = null;
      return;
    }
    const batch = this.pendingScroll;
    this.pendingScroll = null;
    this.scrollInFlight = true;
    this.ctx.waitUntil(
      this.sendCdp(target, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: batch.x,
        y: batch.y,
        deltaX: batch.deltaX,
        deltaY: batch.deltaY,
      })
        .catch(() => {})
        .finally(() => {
          if (batch.seq > this.ackInputSeq) {
            this.ackInputSeq = batch.seq;
          }
          this.scrollInFlight = false;
          if (this.pendingScroll) {
            this.pumpPendingScroll();
          }
          this.scheduleFrame(false);
          this.scheduleA11y(false);
        }),
    );
  }

  private scheduleFrame(immediate = false): void {
    if (this.viewers.size === 0) return;
    if (this.frameInFlight) {
      this.framePending = true;
      return;
    }
    if (immediate) {
      if (this.frameTimer !== null) {
        clearTimeout(this.frameTimer);
        this.frameTimer = null;
      }
      this.ctx.waitUntil(this.renderAndBroadcastFrame());
      return;
    }
    if (this.frameTimer !== null) return;
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      this.ctx.waitUntil(this.renderAndBroadcastFrame());
    }, FRAME_DEBOUNCE_MS);
  }

  private async resolveFontBytes(
    desc: ParsedBvsFontDesc,
    ps: NonNullable<TargetState["pageScript"]>,
  ): Promise<Uint8Array | null> {
    const cached = this.resolvedFontCache.get(desc.fontId);
    if (cached) return cached;

    let raw: Uint8Array | null = null;
    if (desc.source.kind === "asset") {
      const path = desc.source.path;
      const assetCached = this.assetFontCache.get(path);
      if (assetCached) {
        raw = assetCached;
      } else {
        try {
          const resp = await this.env.FONT_ASSETS.fetch(new Request(ASSETS_ORIGIN + path));
          if (resp.ok) {
            raw = new Uint8Array(await resp.arrayBuffer());
            this.assetFontCache.set(path, raw);
          }
        } catch (err) {
          console.warn("[browsish-do] font asset fetch failed:", path, err);
        }
      }
    } else if (desc.source.kind === "engineKey" && this.session) {
      raw = getFontBytes(desc.source.key, this.session.id);
    } else if (desc.source.kind === "url") {
      const reply = await stubQueryDom(ps, "getFontUrlData", { url: desc.source.url }).catch(
        () => null,
      );
      if (reply?.bytes && reply.bytes.byteLength > 0) {
        raw = reply.bytes;
      }
    } else if (desc.source.kind === "inline") {
      raw = desc.source.bytes;
    }

    if (!raw || raw.byteLength === 0) return null;

    // CanvasKit's MakeTypefaceFromData expects raw SFNT (TTF/OTF/TTC), not WOFF/WOFF2.
    let sfnt = raw;
    if (isWoff(raw)) {
      const inflated = inflateFontToSfnt(raw);
      if (inflated && inflated.byteLength > 0) {
        sfnt = inflated;
      }
    }
    this.resolvedFontCache.set(desc.fontId, sfnt);
    return sfnt;
  }

  private resolveImageBytes(desc: ParsedBvsImageDesc): { bytes: Uint8Array; encoding: number } | null {
    if (desc.source.kind === "engineKey") {
      if (!this.session) return null;
      const bytes = getImageBytes(desc.source.key, this.session.id);
      if (!bytes || bytes.byteLength === 0) return null;
      return { bytes, encoding: sniffImageEncoding(bytes, desc.encoding) };
    }
    if (desc.source.bytes.byteLength === 0) return null;
    const encoding =
      desc.encoding === BvsImageEncoding.Rgba8888
        ? BvsImageEncoding.Rgba8888
        : sniffImageEncoding(desc.source.bytes, desc.encoding);
    return { bytes: desc.source.bytes, encoding };
  }

  private intersectKnown(select: (v: ViewerState) => Set<bigint>): Set<bigint> {
    let common: Set<bigint> | null = null;
    for (const v of this.viewers) {
      const s = select(v);
      if (common === null) {
        common = new Set(s);
      } else {
        for (const id of common) {
          if (!s.has(id)) common.delete(id);
        }
      }
    }
    return common ?? new Set();
  }

  private async renderAndBroadcastFrame(): Promise<void> {
    if (this.frameInFlight) {
      this.framePending = true;
      return;
    }
    if (this.viewers.size === 0) return;
    const tab = this.activeTab();
    const target = tab ? this.targetOf(tab) : null;
    const ps = target?.pageScript;
    if (!tab || !target || !ps) return;

    this.frameInFlight = true;
    try {
      // Intersect known resource sets across connected viewers so every viewer receives
      // every font/image it doesn't already have cached.
      const commonFonts = this.intersectKnown((v) => v.knownFonts);
      const commonImages = this.intersectKnown((v) => v.knownImages);

      this.frameSeq += 1n;
      const seq = this.frameSeq;
      const ackSeq = this.ackInputSeq;

      const reply = await stubQueryDom(ps, "recordBvsFrame", {
        frameSeq: Number(seq),
        ackInputSeq: Number(ackSeq),
        dpr: this.dpr,
        knownFontIds: packU64Set(commonFonts),
        knownImageIds: packU64Set(commonImages),
      });
      if (!reply?.packet || reply.packet.byteLength === 0) {
        return;
      }

      const parsed = parseBvsFramePacket(reply.packet);
      if (!parsed) return;

      // 1. Send any new fonts to viewers that lack them.
      for (const f of parsed.newFonts) {
        const bytes = await this.resolveFontBytes(f, ps);
        if (!bytes) continue;
        const msg = encodeDefineFont(f.fontId, f.ttcIndex, "", f.axes, bytes);
        for (const viewer of [...this.viewers]) {
          if (viewer.knownFonts.has(f.fontId)) continue;
          try {
            viewer.ws.send(msg);
            viewer.knownFonts.add(f.fontId);
          } catch {
            this.viewers.delete(viewer);
          }
        }
      }

      // 2. Send any new images to viewers that lack them.
      for (const img of parsed.newImages) {
        const resolved = this.resolveImageBytes(img);
        if (!resolved) continue;
        const msg = encodeDefineImage(
          img.imageId,
          resolved.encoding,
          img.width,
          img.height,
          resolved.bytes,
        );
        for (const viewer of [...this.viewers]) {
          if (viewer.knownImages.has(img.imageId)) continue;
          try {
            viewer.ws.send(msg);
            viewer.knownImages.add(img.imageId);
          } catch {
            this.viewers.delete(viewer);
          }
        }
      }

      // 3. Send DefineDisplayList (only to viewers that haven't seen this dlId) + SceneFrame.
      for (const viewer of [...this.viewers]) {
        try {
          if (!viewer.knownDls.has(parsed.dlId)) {
            viewer.ws.send(parsed.dlFrame);
            viewer.knownDls.add(parsed.dlId);
            // Cap cached display-list IDs per viewer to avoid unbounded growth.
            if (viewer.knownDls.size > 256) {
              const first = viewer.knownDls.values().next();
              if (!first.done) viewer.knownDls.delete(first.value);
            }
          }
          viewer.ws.send(parsed.sceneFrame);
          viewer.lastFrameSeq = seq;
          viewer.lastAckInputSeq = ackSeq;
        } catch {
          this.viewers.delete(viewer);
        }
      }

      tab.lastDlId = parsed.dlId;
      tab.lastScrollX = parsed.scrollX;
      tab.lastScrollY = parsed.scrollY;
      if (!tab.navigating) {
        tab.renderedNavSeq = tab.navSeq;
      }

      // 4. Refresh interactive cursor regions so the client has 0-RTT hover cursors.
      const cursorReply = await stubQueryDom(ps, "bvsCursorRegions", {}).catch(() => null);
      if (cursorReply?.frame && cursorReply.frame.byteLength > 0) {
        this.lastCursorFrame = cursorReply.frame;
        this.broadcast(cursorReply.frame);
      }
      if (!this.lastA11yFrame) {
        this.scheduleA11y(false);
      }

      // 5. Refresh page metadata if title or URL changed via SPA navigation.
      const pageState = await stubQueryDom(ps, "getPageState", {}).catch(() => null);
      if (pageState) {
        const nextUrl = pageState.href || tab.url;
        const nextTitle = pageState.title || tab.title;
        if (nextUrl !== tab.url || nextTitle !== tab.title) {
          tab.url = nextUrl;
          tab.title = nextTitle;
          this.persistTabs();
          this.broadcastTabList();
          this.broadcastPageMeta(tab);
        }
      }
    } catch (err) {
      console.error("[browsish-do] renderAndBroadcastFrame error:", err);
      // If the page isolate was evicted or crashed between frames, resurrect it automatically.
      if (!tab.navigating && tab.url && tab.url !== "about:blank") {
        this.ctx.waitUntil(this.navigateTab(tab, tab.url));
      }
    } finally {
      this.frameInFlight = false;
      if (this.framePending) {
        this.framePending = false;
        this.scheduleFrame();
      }
    }
  }

  private async handleClientMessage(viewer: ViewerState, msg: ClientMessage): Promise<void> {
    const tab = this.activeTab();
    const target = tab ? this.targetOf(tab) : null;

    switch (msg.kind) {
      case "ClientHello": {
        const clamped = clampViewport(Math.round(msg.viewportW), Math.round(msg.viewportH));
        this.viewportW = clamped.width;
        this.viewportH = clamped.height;
        this.dpr = Number.isFinite(msg.dpr) && msg.dpr > 0 ? msg.dpr : 1;
        this.persistTabs();

        viewer.ws.send(
          encodeHelloAck(
            this.session?.id ?? "browsish-do",
            BigInt(Date.now()) * 1000n,
            0,
          ),
        );
        viewer.ws.send(encodeTabList(this.activeTabId, this.buildTabEntries()));
        if (tab) {
          this.broadcastPageMeta(tab);
        }
        if (this.lastCursorFrame) {
          try {
            viewer.ws.send(this.lastCursorFrame);
          } catch {}
        }
        if (this.lastA11yFrame) {
          try {
            viewer.ws.send(this.lastA11yFrame);
          } catch {}
        }
        if (target) {
          target.viewportWidth = this.viewportW;
          target.viewportHeight = this.viewportH;
          target.deviceScaleFactor = this.dpr;
          if (target.pageScript) {
            await stubQueryDom(target.pageScript, "setViewport", {
              width: this.viewportW,
              height: this.viewportH,
              mobile: this.viewportW < 768,
            }).catch(() => {});
          }
        }
        this.scheduleFrame(true);
        this.scheduleA11y(true);
        break;
      }

      case "ViewportResize": {
        const clamped = clampViewport(Math.round(msg.viewportW), Math.round(msg.viewportH));
        if (
          clamped.width === this.viewportW &&
          clamped.height === this.viewportH &&
          Math.abs((msg.dpr || 1) - this.dpr) < 0.01
        ) {
          return;
        }
        this.viewportW = clamped.width;
        this.viewportH = clamped.height;
        this.dpr = Number.isFinite(msg.dpr) && msg.dpr > 0 ? msg.dpr : 1;
        this.persistTabs();
        if (target) {
          target.viewportWidth = this.viewportW;
          target.viewportHeight = this.viewportH;
          target.deviceScaleFactor = this.dpr;
          if (target.pageScript) {
            await stubQueryDom(target.pageScript, "setViewport", {
              width: this.viewportW,
              height: this.viewportH,
              mobile: this.viewportW < 768,
            }).catch(() => {});
          }
        }
        this.scheduleFrame(true);
        break;
      }

      case "Navigate": {
        if (!tab) {
          await this.createTabInternal(normalizeUrl(msg.url), true);
        } else {
          const targetUrl = normalizeUrl(msg.url);
          if (tab.navigating && normalizeUrl(tab.url) === targetUrl) {
            break;
          }
          await this.navigateTab(tab, targetUrl);
        }
        break;
      }

      case "NavAction": {
        if (!tab || !target) return;
        if (msg.action === 2) {
          await this.navigateTab(tab, tab.url);
        } else {
          const hist = (await this.sendCdp(target, "Page.getNavigationHistory", {})) as {
            currentIndex?: number;
            entries?: Array<{ id: number; url: string }>;
          };
          const idx = hist?.currentIndex ?? 0;
          const entries = hist?.entries ?? [];
          const nextIdx = msg.action === 0 ? idx - 1 : idx + 1;
          const entry = entries[nextIdx];
          if (entry) {
            tab.isLoading = true;
            this.broadcastPageMeta(tab);
            await this.sendCdp(target, "Page.navigateToHistoryEntry", { entryId: entry.id }).catch(
              () => {},
            );
            tab.url = target.url || entry.url;
            tab.title = target.title || tab.url;
            tab.isLoading = false;
            this.persistTabs();
            this.broadcastTabList();
            this.broadcastPageMeta(tab);
            this.scheduleFrame(true);
          }
        }
        break;
      }

      case "PointerEvent": {
        if (!target) return;
        const cdpMods = bvsModifiersToCdp(msg.modifiers);
        if (msg.eventKind === 0) {
          // Coalesce mouseMoved out-of-band so clicks and scrolls never queue behind hover traffic.
          const buttons = (msg.button & 0x80) !== 0 ? msg.button & 0x07 : 0;
          this.pendingMove = { x: msg.x, y: msg.y, modifiers: cdpMods, buttons };
          this.pumpPendingMove();
          return;
        }
        this.pendingMove = null;
        if (msg.seq > this.ackInputSeq) {
          this.ackInputSeq = msg.seq;
        }
        const rawBtn = msg.button & 0x0f;
        const clickCount = Math.max(1, (msg.button >> 4) & 0x03);
        const type = msg.eventKind === 1 ? "mousePressed" : "mouseReleased";
        await this.sendCdp(target, "Input.dispatchMouseEvent", {
          type,
          x: msg.x,
          y: msg.y,
          button: cdpMouseButton(rawBtn),
          clickCount,
          modifiers: cdpMods,
        }).catch(() => {});
        if (type === "mouseReleased") {
          // Sync URL/title immediately if a click triggered navigation.
          if (tab) {
            if (target.url && target.url !== tab.url) {
              tab.url = target.url;
              tab.title = target.title || tab.url;
              this.persistTabs();
              this.broadcastTabList();
              this.broadcastPageMeta(tab);
            }
          }
          this.scheduleA11y(false);
        }
        this.scheduleFrame(true);
        break;
      }

      case "ScrollEvent": {
        if (!target) return;
        if (this.pendingScroll) {
          this.pendingScroll.seq = msg.seq;
          this.pendingScroll.x = msg.x;
          this.pendingScroll.y = msg.y;
          this.pendingScroll.deltaX += msg.deltaX;
          this.pendingScroll.deltaY += msg.deltaY;
        } else {
          this.pendingScroll = {
            seq: msg.seq,
            x: msg.x,
            y: msg.y,
            deltaX: msg.deltaX,
            deltaY: msg.deltaY,
          };
        }
        this.pumpPendingScroll();
        break;
      }

      case "KeyEvent": {
        if (msg.seq > this.ackInputSeq) {
          this.ackInputSeq = msg.seq;
        }
        if (!target) return;
        const cdpMods = bvsModifiersToCdp(msg.modifiers);
        const type = msg.eventKind === 0 ? "keyDown" : "keyUp";
        await this.sendCdp(target, "Input.dispatchKeyEvent", {
          type,
          key: msg.key,
          code: msg.code,
          text: msg.eventKind === 0 ? msg.text : "",
          modifiers: cdpMods,
        }).catch(() => {});
        this.scheduleFrame(true);
        if (msg.eventKind === 1) {
          this.scheduleA11y(false);
        }
        break;
      }

      case "ClipboardPaste": {
        if (!target || !msg.text) return;
        await this.sendCdp(target, "Input.insertText", { text: msg.text }).catch(() => {});
        this.scheduleFrame(true);
        break;
      }

      case "TabCreate": {
        const url = normalizeUrl(msg.url || this.env.BROWSISH_DEFAULT_URL || "https://example.com");
        await this.createTabInternal(url, true);
        break;
      }

      case "TabSelect": {
        const next = this.tabs.get(msg.tabId);
        if (!next) return;
        this.activeTabId = next.tabId;
        this.persistTabs();
        this.broadcastTabList();
        this.broadcastPageMeta(next);
        const nextTarget = this.targetOf(next);
        if (nextTarget) {
          nextTarget.viewportWidth = this.viewportW;
          nextTarget.viewportHeight = this.viewportH;
          nextTarget.deviceScaleFactor = this.dpr;
          if (!nextTarget.pageScript && next.url && next.url !== "about:blank") {
            await this.navigateTab(next, next.url);
            return;
          }
          if (nextTarget.pageScript) {
            await stubQueryDom(nextTarget.pageScript, "setViewport", {
              width: this.viewportW,
              height: this.viewportH,
              mobile: this.viewportW < 768,
            }).catch(() => {});
          }
        }
        this.scheduleFrame(true);
        break;
      }

      case "TabClose": {
        const closing = this.tabs.get(msg.tabId);
        if (!closing || !this.dispatchCtx) return;
        this.tabs.delete(msg.tabId);
        await closeTargetInternal(this.dispatchCtx, closing.targetId).catch(() => {});
        if (this.tabs.size === 0) {
          await this.createTabInternal("about:blank", false);
        } else if (this.activeTabId === msg.tabId) {
          const fallback = this.tabs.values().next().value;
          if (fallback) this.activeTabId = fallback.tabId;
          this.persistTabs();
          this.broadcastTabList();
          const cur = this.activeTab();
          if (cur) this.broadcastPageMeta(cur);
        } else {
          this.persistTabs();
          this.broadcastTabList();
        }
        this.scheduleFrame(true);
        break;
      }

      case "A11yAction": {
        if (!target?.pageScript) return;
        if (msg.action === 2 /* SetValue */) {
          await stubQueryDom(target.pageScript, "setControlValueAsUser", {
            nodeId: msg.backendDomNodeId,
            value: msg.value,
          }).catch(() => {});
        } else if (msg.action === 1 /* Click */) {
          const rect = await stubQueryDom(target.pageScript, "getRect", {
            nodeId: msg.backendDomNodeId,
          }).catch(() => null);
          if (rect?.rect) {
            const cx = rect.rect.x + rect.rect.width / 2;
            const cy = rect.rect.y + rect.rect.height / 2;
            await this.sendCdp(target, "Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: cx,
              y: cy,
              button: "left",
              clickCount: 1,
            }).catch(() => {});
            await this.sendCdp(target, "Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: cx,
              y: cy,
              button: "left",
              clickCount: 1,
            }).catch(() => {});
          }
        }
        this.scheduleFrame(true);
        this.scheduleA11y(false);
        break;
      }

      default:
        break;
    }
  }

  private recordOwnerHeaders(request: Request): void {
    const sub = request.headers.get("X-Browsish-User-Sub");
    if (sub && sub !== this.ownerSub) {
      this.ownerSub = sub;
      this.writeMeta("owner_sub", sub);
    }
    const sess = request.headers.get("X-Browsish-Session-Name");
    if (sess && sess !== this.sessionName) {
      this.sessionName = sess;
      this.writeMeta("session_name", sess);
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    this.recordOwnerHeaders(request);

    if (url.pathname === "/api/status") {
      await this.tailnetEgress.refreshConfig(false).catch(() => {});
      this.tailnetEgress.warmUp();
      let deliveredFrameSeq = 0;
      for (const v of this.viewers) {
        const n = Number(v.lastFrameSeq);
        if (n > deliveredFrameSeq) deliveredFrameSeq = n;
      }
      const active = this.activeTab();
      return Response.json({
        engine: "kitesurf-do",
        protocol: "bvs-v1",
        activeTabId: this.activeTabId,
        tabs: this.buildTabEntries(),
        viewers: this.viewers.size,
        frameSeq: Number(this.frameSeq),
        deliveredFrameSeq,
        activeNavSeq: active?.navSeq ?? 0,
        activeRenderedNavSeq: active?.renderedNavSeq ?? 0,
        scroll: { x: active?.lastScrollX ?? 0, y: active?.lastScrollY ?? 0 },
        a11yTreeSeq: Number(this.treeSeq),
        viewport: { width: this.viewportW, height: this.viewportH, dpr: this.dpr },
        tailscale: this.tailnetEgress.getStatus(),
      });
    }

    if (url.pathname === "/ws" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const startUrl = url.searchParams.get("url") ?? undefined;
      await this.ensureBooted(startUrl);

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();

      const viewer: ViewerState = {
        ws: server,
        knownFonts: new Set(),
        knownImages: new Set(),
        knownDls: new Set(),
        lastFrameSeq: 0n,
        lastAckInputSeq: 0n,
        queue: Promise.resolve(),
      };
      this.viewers.add(viewer);

      server.addEventListener("message", (ev) => {
        const raw = ev.data;
        const job = viewer.queue.then(async () => {
          let payload: ArrayBuffer | Uint8Array | null = null;
          if (raw instanceof ArrayBuffer) {
            payload = raw;
          } else if (ArrayBuffer.isView(raw)) {
            payload = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
          } else if (raw && typeof (raw as Blob).arrayBuffer === "function") {
            payload = await (raw as Blob).arrayBuffer();
          } else {
            console.warn(
              "[browsish-do] ignoring non-binary WS message:",
              typeof raw,
              Object.prototype.toString.call(raw),
            );
            return;
          }
          let msg: ClientMessage;
          try {
            msg = decodeClientMessage(payload);
          } catch (err) {
            console.warn("[browsish-do] bad BVS client message:", err);
            return;
          }
          await this.handleClientMessage(viewer, msg);
        }).catch((err) => {
          console.error("[browsish-do] handleClientMessage threw:", err);
        });
        viewer.queue = job;
        this.ctx.waitUntil(job);
      });

      const onClose = () => {
        this.viewers.delete(viewer);
      };
      server.addEventListener("close", onClose);
      server.addEventListener("error", onClose);

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not found", { status: 404 });
  }
}
