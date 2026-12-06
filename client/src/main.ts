import { A11yOverlay } from "./a11y/overlay";
import { BvsAudioPlayer } from "./audio/player";
import { BackgroundPause } from "./background_pause";
import { ChromeUiController } from "./chrome_ui";
import {
  encodeA11yAction,
  encodeClientHello,
  encodeClipboardPaste,
  encodeContextMenuRequest,
  encodeFindInPage,
  encodeKeyEvent,
  encodeNavAction,
  encodeNavigate,
  encodePointerEvent,
  encodeScrollEvent,
  encodeSelectOption,
  encodeTabClose,
  encodeTabCreate,
  encodeTabSelect,
  encodeViewportResize,
} from "./bvs/codec";
import {
  type A11yActionKind,
  CURSOR_CSS,
  CURSOR_REGION_EDITABLE,
  CURSOR_REGION_FIXED,
  CURSOR_REGION_PASS_THROUGH,
  type CursorRegion,
  type Rect,
  type SelectOptionItem,
  type TabInfo,
} from "./bvs/types";
import { BrowsishRenderer, type RenderStats } from "./renderer/engine";
import { ScrollWireCoalescer } from "./renderer/scroll";
import { TouchController, ViewZoomController, type ViewZoomState } from "./renderer/touch";
import {
  computeSceneFit,
  scenePointToView,
  viewPointToScene,
  type SceneFit,
} from "./renderer/viewport";
import type { MainToWorkerMsg, WorkerToMainMsg } from "./renderer/worker-protocol";
import { NET_PROFILES, type NetSimStats } from "./transport/netsim";
import { BvsAutoTransport, type TransportKind, type WtInfo } from "./transport/wt";

function modifiersFromEvent(e: MouseEvent | KeyboardEvent): number {
  let m = 0;
  if (e.shiftKey) m |= 1;
  if (e.ctrlKey) m |= 2;
  if (e.altKey) m |= 4;
  if (e.metaKey) m |= 8;
  return m;
}

function wsEndpoint(): string {
  const basePath = location.pathname.endsWith(".html")
    ? location.pathname.slice(0, location.pathname.lastIndexOf("/") + 1)
    : location.pathname.endsWith("/")
      ? location.pathname
      : `${location.pathname}/`;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${basePath}ws`;
}

function percentile(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

interface ClientBackend {
  resize(w: number, h: number, dpr: number): void;
  navigate(url: string): void;
  navAction(action: 0 | 1 | 2): void;
  setNetProfile(profileId: string): void;
  pointer(kind: 0 | 1 | 2, button: number, x: number, y: number, modifiers: number): void;
  wheel(x: number, y: number, deltaX: number, deltaY: number): void;
  fling(x: number, y: number, vx: number, vy: number): boolean;
  cancelFling(): void;
  key(kind: 0 | 1, modifiers: number, code: string, key: string, text: string): void;
  clipboardPaste(text: string): void;
  tabCreate(url?: string): void;
  tabSelect(tabId: number): void;
  tabClose(tabId: number): void;
  a11yAction(backendDomNodeId: number, action: A11yActionKind, value?: string): void;
  findInPage(query: string, forward: boolean, next: boolean): void;
  selectOption(index: number): void;
  requestContextMenu(x: number, y: number): void;
  setViewZoom(
    scale: number,
    originX: number,
    originY: number,
    panX?: number,
    panY?: number,
  ): void;
  resetBench(): void;
  /** Drops (true) or re-opens (false) the connection to the browser. */
  setPaused(paused: boolean): void;
  capturePng(): Promise<Uint8Array | null>;
  latestStats(): {
    render: RenderStats;
    net: NetSimStats;
    localScrollY: number;
    serverScrollY: number;
  } | null;
}

async function boot() {
  const canvas = document.getElementById("surface") as HTMLCanvasElement;
  const mobileKbd = document.getElementById("mobile-kbd") as HTMLInputElement | null;
  const a11yRoot = document.getElementById("a11y-root") as HTMLElement;
  const wrap = document.getElementById("viewport-wrap") as HTMLElement;
  const tabBar = document.getElementById("tab-bar") as HTMLElement;
  const tabListEl = document.getElementById("tab-list") as HTMLElement;
  const btnNewTab = document.getElementById("btn-new-tab") as HTMLButtonElement;
  const chrome = document.getElementById("chrome") as HTMLElement;
  const hud = document.getElementById("hud") as HTMLElement;
  const statusPill = document.getElementById("status-pill") as HTMLElement;
  const urlForm = document.getElementById("url-form") as HTMLFormElement;
  const urlInput = document.getElementById("url-input") as HTMLInputElement;
  const btnBack = document.getElementById("btn-back") as HTMLButtonElement;
  const btnFwd = document.getElementById("btn-fwd") as HTMLButtonElement;
  const btnReload = document.getElementById("btn-reload") as HTMLButtonElement;
  const netSelect = document.getElementById("net-select") as HTMLSelectElement;
  const btnHud = document.getElementById("btn-hud") as HTMLButtonElement;
  const loadBar = document.getElementById("load-bar") as HTMLElement;
  const loadBarFill = document.getElementById("load-bar-fill") as HTMLElement;
  const findBar = document.getElementById("find-bar") as HTMLElement;
  const findInput = document.getElementById("find-input") as HTMLInputElement;
  const findCount = document.getElementById("find-count") as HTMLElement;
  const findPrev = document.getElementById("find-prev") as HTMLButtonElement;
  const findNext = document.getElementById("find-next") as HTMLButtonElement;
  const findClose = document.getElementById("find-close") as HTMLButtonElement;
  const selectPopup = document.getElementById("select-popup") as HTMLElement;
  const contextMenu = document.getElementById("context-menu") as HTMLElement;
  const downloadToast = document.getElementById("download-toast") as HTMLElement;

  const params = new URLSearchParams(location.search);
  const initialNet = params.get("net") ?? "direct";
  // Opened once, on the first connection: reconnects keep wherever the user went since.
  let initialRoute = params.get("url");
  const bareMode = params.get("bare") === "1";
  const forceWs = params.get("transport") === "ws";
  const dprOverride = Number(params.get("dpr"));
  const forceMainThread = params.get("worker") === "0";
  const forceWorker = params.get("worker") === "1";
  const detectSoftwareWebGL = (): boolean => {
    try {
      const probe = document.createElement("canvas");
      const gl = (probe.getContext("webgl2") ?? probe.getContext("webgl")) as
        | WebGLRenderingContext
        | null;
      if (!gl) return true;
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = String(
        (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) ?? "",
      );
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      return /swiftshader|llvmpipe|softpipe|mesa offscreen|basic render driver/i.test(renderer);
    } catch {
      return false;
    }
  };
  // When running inside a software-GL environment (such as a headless Browsish container
  // using SwiftShader), prefer MainThread + CanvasKit Software 2D canvas so the outer
  // Browsish capturer can read pixels from a software TextureLayerImpl instead of an
  // uncaptured OffscreenCanvas SurfaceLayer or GPU-only WebGL SharedImage.
  const forceSoftware = params.get("sw") === "1" || (!forceWorker && detectSoftwareWebGL());
  const useWorker =
    !forceMainThread &&
    !forceSoftware &&
    typeof canvas.transferControlToOffscreen === "function";

  // Unique per-document token published on the document element so browsish-server can
  // detect when an instance is opened inside one of its own tabs and reject the
  // self-nesting loop. It is a DOM attribute because the server reads it from an isolated
  // world, which shares the DOM but not the page's JavaScript globals.
  const clientToken =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `tok-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  document.documentElement.setAttribute("data-browsish-client-token", clientToken);

  let wtUrl: string | null = null;
  let wtCertHashBase64: string | null = null;
  if (!forceWs && typeof (window as unknown as { WebTransport?: unknown }).WebTransport === "function") {
    try {
      const resp = await fetch("/api/wt-info");
      if (resp.ok) {
        const info = (await resp.json()) as WtInfo;
        if (info.enabled && info.port) {
          wtUrl = `https://${location.hostname}:${info.port}/wt`;
          wtCertHashBase64 = info.certHashBase64 ?? null;
        }
      }
    } catch {
      // ignore; fall back to WebSocket
    }
  }

  if (bareMode) {
    tabBar.style.display = "none";
    chrome.style.display = "none";
    hud.style.display = "none";
    a11yRoot.style.display = "none";
  }

  const HUD_STORAGE_KEY = "browsish.hud";
  const hudParam = params.get("hud");
  const isCompactViewport = () =>
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 768px), (pointer: coarse)").matches;
  let hudVisible = !bareMode;
  if (!bareMode) {
    if (hudParam === "0" || hudParam === "false") {
      hudVisible = false;
    } else if (hudParam === "1" || hudParam === "true") {
      hudVisible = true;
    } else {
      let saved: string | null = null;
      try {
        saved = localStorage.getItem(HUD_STORAGE_KEY);
      } catch {
        // ignore storage restrictions
      }
      if (saved === "0") {
        hudVisible = false;
      } else if (saved === "1") {
        hudVisible = true;
      } else if (isCompactViewport()) {
        hudVisible = false;
      }
    }
  }
  const setHudVisible = (visible: boolean, persist = true) => {
    hudVisible = !bareMode && visible;
    hud.classList.toggle("hidden", !hudVisible);
    btnHud.classList.toggle("active", hudVisible);
    btnHud.setAttribute("aria-pressed", hudVisible ? "true" : "false");
    if (persist) {
      try {
        localStorage.setItem(HUD_STORAGE_KEY, hudVisible ? "1" : "0");
      } catch {
        // ignore storage restrictions
      }
    }
  };
  setHudVisible(hudVisible, false);
  btnHud.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    setHudVisible(!hudVisible);
    canvas.focus();
  });
  btnHud.addEventListener("click", (e) => {
    // Support keyboard (Enter/Space) and assistive activation without double-firing on mouse
    if (e.detail !== 0) return;
    setHudVisible(!hudVisible);
    canvas.focus();
  });

  for (const p of NET_PROFILES) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.label;
    if (p.id === initialNet) opt.selected = true;
    netSelect.appendChild(opt);
  }

  const measureViewport = () => {
    const rect = wrap.getBoundingClientRect();
    const dpr =
      Number.isFinite(dprOverride) && dprOverride > 0
        ? dprOverride
        : window.devicePixelRatio || 1;
    return {
      w: Math.max(1, Math.round(rect.width)),
      h: Math.max(1, Math.round(rect.height)),
      dpr,
    };
  };
  let cachedViewport = measureViewport();
  let cachedCanvasRect: DOMRect | null = null;
  const refreshViewportMetrics = () => {
    cachedViewport = measureViewport();
    cachedCanvasRect = canvas.getBoundingClientRect();
    return cachedViewport;
  };
  const currentViewport = () => cachedViewport;
  const getCanvasRect = () => cachedCanvasRect ?? (cachedCanvasRect = canvas.getBoundingClientRect());

  // Main-thread event-loop stall monitor (identical in both modes for apples-to-apples comparison)
  const mainRafDeltas: number[] = [];
  let lastMainRaf = performance.now();
  let mainJankFrames = 0;
  let mainMaxGapMs = 0;
  const trackMainRaf = (now: number) => {
    const dt = now - lastMainRaf;
    lastMainRaf = now;
    if (dt < 5000) {
      mainRafDeltas.push(dt);
      if (mainRafDeltas.length > 600) mainRafDeltas.shift();
      if (dt > mainMaxGapMs) mainMaxGapMs = dt;
      if (dt > 33.4) mainJankFrames += 1;
    }
    requestAnimationFrame(trackMainRaf);
  };
  requestAnimationFrame(trackMainRaf);

  let isConnected = false;
  let activeTransport: TransportKind = "WebSocket";
  let currentUrl = "";
  let isPageLoading = true;
  /** Page tabs (the tab strip); `allTargets` also has extension popups and side panels. */
  let currentTabs: TabInfo[] = [];
  let allTargets: TabInfo[] = [];
  let activeTabId = 0;
  let pendingTabSelectId: number | null = null;
  let pendingTabSelectAt = 0;

  let cursorRegions: { scrollX: number; scrollY: number; regions: CursorRegion[] } | null = null;
  let localScrollX = 0;
  let localScrollY = 0;
  let lastServerCursor = 0;
  let lastPointerX = -1;
  let lastPointerY = -1;
  let lastPointerMoveAt = 0;
  let lastHitPassThrough = false;
  let isPointerDragging = false;

  const setCanvasCursor = (css: string) => {
    if (canvas.style.cursor !== css) {
      canvas.style.cursor = css;
    }
  };

  const hitTestLocalCursor = (
    x: number,
    y: number,
  ): { cursor: number; passThrough: boolean; editable: boolean } | null => {
    if (!cursorRegions || cursorRegions.regions.length === 0) {
      return null;
    }
    const dx = localScrollX - cursorRegions.scrollX;
    const dy = localScrollY - cursorRegions.scrollY;
    const regs = cursorRegions.regions;
    for (let i = regs.length - 1; i >= 0; i--) {
      const r = regs[i];
      const fixed = (r.flags & CURSOR_REGION_FIXED) !== 0;
      const px = fixed ? x : x + dx;
      const py = fixed ? y : y + dy;
      if (px >= r.rect[0] && px <= r.rect[2] && py >= r.rect[1] && py <= r.rect[3]) {
        const editable = (r.flags & CURSOR_REGION_EDITABLE) !== 0;
        if ((r.flags & CURSOR_REGION_PASS_THROUGH) !== 0) {
          return { cursor: lastServerCursor, passThrough: true, editable };
        }
        return { cursor: r.cursor, passThrough: false, editable };
      }
    }
    return { cursor: 0, passThrough: false, editable: false };
  };

  const applyLocalCursor = (x: number, y: number): boolean => {
    const hit = hitTestLocalCursor(x, y);
    if (!hit) {
      lastHitPassThrough = false;
      return false;
    }
    lastHitPassThrough = hit.passThrough;
    setCanvasCursor(CURSOR_CSS[hit.cursor] ?? "default");
    return true;
  };

  const onCursorRegions = (scrollX: number, scrollY: number, regions: CursorRegion[]) => {
    cursorRegions = { scrollX, scrollY, regions };
    if (lastPointerX >= 0 && lastPointerY >= 0 && !isPointerDragging) {
      applyLocalCursor(lastPointerX, lastPointerY);
    }
  };

  const isCoarsePointer =
    typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

  const onScrollSync = (sx: number, sy: number) => {
    localScrollX = sx;
    localScrollY = sy;
    if (!isCoarsePointer && lastPointerX >= 0 && lastPointerY >= 0 && !isPointerDragging) {
      applyLocalCursor(lastPointerX, lastPointerY);
    }
  };

  let chromeUi: ChromeUiController | null = null;
  let currentTitle = "";

  let selfNestedBlocked = false;
  const onSelfNested = () => {
    if (selfNestedBlocked) return;
    selfNestedBlocked = true;
    isConnected = false;
    statusPill.textContent = "blocked · self-nested";
    statusPill.classList.remove("connected");
    chromeUi?.setConnectionState(false, statusPill.textContent);
    chromeUi?.setPaused(true);

    const existing = document.getElementById("self-nested-notice");
    if (existing) return;
    const notice = document.createElement("div");
    notice.id = "self-nested-notice";
    notice.setAttribute("role", "alert");
    notice.style.cssText =
      "position:absolute;inset:0;z-index:20;display:grid;place-items:center;padding:24px;background:rgba(7,11,20,0.94);color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,Inter,Segoe UI,sans-serif;";
    const card = document.createElement("div");
    card.style.cssText =
      "max-width:440px;width:100%;background:#0d1424;border:1px solid #334155;border-radius:14px;padding:24px;box-shadow:0 20px 56px rgba(0,0,0,0.55);";
    const h = document.createElement("h2");
    h.textContent = "This browser cannot be opened inside itself";
    h.style.cssText = "margin:0 0 10px;font-size:17px;font-weight:700;color:#f8fafc;";
    const p = document.createElement("p");
    p.textContent =
      "Opening the same Browsish instance inside one of its own tabs would shrink the viewport in a feedback loop and mirror frames infinitely. Open a different browser instance instead.";
    p.style.cssText = "margin:0 0 18px;font-size:13.5px;line-height:1.55;color:#94a3b8;";
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:10px;flex-wrap:wrap;";
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.textContent = "Go back";
    backBtn.style.cssText =
      "height:34px;padding:0 14px;border-radius:8px;border:1px solid #38bdf8;background:#0284c7;color:#fff;font-size:13px;font-weight:600;cursor:pointer;";
    backBtn.addEventListener("click", () => history.back());
    row.appendChild(backBtn);
    if (location.pathname.startsWith("/i/")) {
      const dashLink = document.createElement("a");
      dashLink.href = "/";
      dashLink.textContent = "Your browsers";
      dashLink.style.cssText =
        "height:34px;padding:0 14px;border-radius:8px;border:1px solid #334155;background:#111827;color:#e2e8f0;font-size:13px;font-weight:600;text-decoration:none;display:inline-flex;align-items:center;";
      row.appendChild(dashLink);
    }
    card.append(h, p, row);
    notice.appendChild(card);
    wrap.appendChild(notice);
  };

  const onStatus = (connected: boolean, transport: TransportKind = activeTransport) => {
    if (selfNestedBlocked) return;
    isConnected = connected;
    activeTransport = transport;
    if (connected) {
      statusPill.textContent =
        transport === "WebTransport" ? "connected · H3" : "connected · WS";
      statusPill.classList.add("connected");
      chromeUi?.setConnectionState(true, statusPill.textContent);
    } else {
      statusPill.textContent = "reconnecting…";
      statusPill.classList.remove("connected");
      chromeUi?.setConnectionState(false, statusPill.textContent);
    }
  };

  let loadBarProgress = 0;
  let loadBarTickTimer: number | null = null;
  let loadBarFadeTimer: number | null = null;

  const setLoadingUi = (loading: boolean, resetProgress = false) => {
    isPageLoading = loading;
    btnReload.classList.toggle("loading", loading);
    if (bareMode) return;
    if (loadBarFadeTimer !== null) {
      window.clearTimeout(loadBarFadeTimer);
      loadBarFadeTimer = null;
    }
    if (loading) {
      if (resetProgress || loadBarProgress === 0 || loadBarProgress >= 100) {
        loadBarProgress = 18;
        loadBarFill.style.transition = "none";
        loadBarFill.style.width = "0%";
        void loadBarFill.offsetWidth;
        loadBarFill.style.transition = "";
      }
      loadBar.classList.add("active");
      loadBarFill.style.width = `${loadBarProgress}%`;
      if (loadBarTickTimer === null) {
        loadBarTickTimer = window.setInterval(() => {
          if (!isPageLoading) {
            if (loadBarTickTimer !== null) {
              window.clearInterval(loadBarTickTimer);
              loadBarTickTimer = null;
            }
            return;
          }
          // Asymptotically approach 92% like Chrome/Safari while waiting for loadEventFired
          loadBarProgress += (92 - loadBarProgress) * 0.14;
          loadBarFill.style.width = `${loadBarProgress.toFixed(1)}%`;
        }, 160);
      }
    } else {
      if (loadBarTickTimer !== null) {
        window.clearInterval(loadBarTickTimer);
        loadBarTickTimer = null;
      }
      if (loadBar.classList.contains("active")) {
        loadBarProgress = 100;
        loadBarFill.style.width = "100%";
        loadBarFadeTimer = window.setTimeout(() => {
          loadBar.classList.remove("active");
          loadBarFadeTimer = window.setTimeout(() => {
            if (!isPageLoading) {
              loadBarProgress = 0;
              loadBarFill.style.transition = "none";
              loadBarFill.style.width = "0%";
              void loadBarFill.offsetWidth;
              loadBarFill.style.transition = "";
            }
            loadBarFadeTimer = null;
          }, 240);
        }, 140);
      }
    }
  };

  const onPageMeta = (meta: {
    url: string;
    title: string;
    cursor: number;
    canGoBack: boolean;
    canGoForward: boolean;
    isLoading: boolean;
  }) => {
    const urlChanged = currentUrl !== "" && meta.url !== currentUrl;
    if (urlChanged) {
      closeContextMenu();
    }
    if (urlChanged && meta.isLoading) {
      cursorRegions = null;
      lastHitPassThrough = false;
    }
    currentUrl = meta.url;
    currentTitle = meta.title;
    setLoadingUi(meta.isLoading, urlChanged && meta.isLoading);
    if (document.activeElement !== urlInput) {
      urlInput.value = meta.url;
    }
    document.title = meta.title;
    chromeUi?.onMetaUpdate(meta.url, meta.title, meta.canGoBack, meta.canGoForward);
    const prevServerCursor = lastServerCursor;
    lastServerCursor = meta.cursor;
    const hasLocalRegions = cursorRegions !== null && cursorRegions.regions.length > 0;
    const activeRttMs = backend?.latestStats()?.net.profile.rttMs ?? 0;
    const stationaryThresholdMs = Math.max(150, activeRttMs * 1.5 + 60);
    const stationaryServerOverride =
      meta.cursor !== prevServerCursor && performance.now() - lastPointerMoveAt >= stationaryThresholdMs;
    if (
      !hasLocalRegions ||
      lastHitPassThrough ||
      lastPointerX < 0 ||
      isPointerDragging ||
      stationaryServerOverride
    ) {
      setCanvasCursor(CURSOR_CSS[meta.cursor] ?? "default");
    }
    btnBack.disabled = !meta.canGoBack;
    btnFwd.disabled = !meta.canGoForward;
  };

  const onClipboardCopy = (text: string) => {
    if (!text) return;
    navigator.clipboard?.writeText(text).catch(() => {});
  };

  let lastFindResult = { activeMatch: 0, totalMatches: 0 };
  let lastFileChooser: { backendDomNodeId: number; multiple: boolean } | null = null;
  let lastDownload: { downloadId: string; filename: string; sizeBytes: number } | null = null;
  let downloadToastTimer: number | null = null;

  const onFindResult = (activeMatch: number, totalMatches: number) => {
    lastFindResult = { activeMatch, totalMatches };
    findCount.textContent = findInput.value ? `${activeMatch} / ${totalMatches}` : "";
  };

  const closeSelectPopup = (notifyRemote: boolean) => {
    if (!selectPopup.classList.contains("open")) return;
    selectPopup.classList.remove("open");
    selectPopup.innerHTML = "";
    if (notifyRemote) backend.selectOption(-1);
  };

  const onSelectPopup = (rect: Rect, selectedIndex: number, options: SelectOptionItem[]) => {
    if (bareMode) return;
    closeContextMenu();
    selectPopup.innerHTML = "";
    let lastGroup = "";
    for (const opt of options) {
      if (opt.group && opt.group !== lastGroup) {
        const hdr = document.createElement("div");
        hdr.className = "select-group";
        hdr.textContent = opt.group;
        selectPopup.appendChild(hdr);
        lastGroup = opt.group;
      }
      const row = document.createElement("div");
      row.className = "select-option";
      row.setAttribute("role", "option");
      row.dataset.index = String(opt.index);
      if (opt.index === selectedIndex) {
        row.classList.add("selected");
        row.setAttribute("aria-selected", "true");
      }
      if (opt.disabled) row.classList.add("disabled");
      row.textContent = opt.label;
      row.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (opt.disabled) return;
        backend.selectOption(opt.index);
        closeSelectPopup(false);
        canvas.focus();
      });
      selectPopup.appendChild(row);
    }
    const vp = currentViewport();
    const tl = pageToView(rect[0], rect[1]);
    const br = pageToView(rect[2], rect[3]);
    const minW = Math.max(160, Math.round(br.x - tl.x));
    const left = Math.max(4, Math.min(tl.x, vp.w - Math.min(minW, 360) - 4));
    const top = Math.max(4, Math.min(br.y + 2, vp.h - 220));
    selectPopup.style.left = `${left}px`;
    selectPopup.style.top = `${top}px`;
    selectPopup.style.minWidth = `${minW}px`;
    selectPopup.classList.add("open");
  };

  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  const modSymbol = isMac ? "⌘" : "Ctrl+";
  const modBit = isMac ? 8 : 2;

  const isSafeContextLink = (url: string): boolean => {
    const trimmed = url.trim().toLowerCase();
    return (
      trimmed.startsWith("http://") ||
      trimmed.startsWith("https://") ||
      trimmed.startsWith("mailto:") ||
      trimmed.startsWith("data:")
    );
  };

  interface ContextMenuItemDef {
    label: string;
    shortcut?: string;
    disabled?: boolean;
    action: () => void;
  }

  let currentContextMenuItems: string[] = [];
  let contextMenuButtons: HTMLButtonElement[] = [];
  let contextMenuActiveIndex = -1;

  const setContextMenuHighlight = (index: number) => {
    if (contextMenuActiveIndex >= 0 && contextMenuActiveIndex < contextMenuButtons.length) {
      contextMenuButtons[contextMenuActiveIndex].classList.remove("highlighted");
    }
    contextMenuActiveIndex = index;
    if (index >= 0 && index < contextMenuButtons.length) {
      contextMenuButtons[index].classList.add("highlighted");
    }
  };

  const moveContextMenuHighlight = (delta: 1 | -1) => {
    const n = contextMenuButtons.length;
    if (n === 0) return;
    let idx = contextMenuActiveIndex;
    for (let step = 0; step < n; step++) {
      if (idx < 0) {
        idx = delta === 1 ? 0 : n - 1;
      } else {
        idx = (idx + delta + n) % n;
      }
      if (!contextMenuButtons[idx].disabled) {
        setContextMenuHighlight(idx);
        return;
      }
    }
  };

  const selectEdgeContextMenuItem = (fromEnd: boolean) => {
    const n = contextMenuButtons.length;
    if (n === 0) return;
    for (let i = 0; i < n; i++) {
      const idx = fromEnd ? n - 1 - i : i;
      if (!contextMenuButtons[idx].disabled) {
        setContextMenuHighlight(idx);
        return;
      }
    }
  };

  let contextMenuGen = 0;
  let pendingContextMenuReq: { gen: number; tabId: number; url: string } | null = null;

  const closeContextMenu = () => {
    contextMenuGen += 1;
    pendingContextMenuReq = null;
    if (!contextMenu.classList.contains("open") && contextMenuButtons.length === 0) return;
    contextMenu.classList.remove("open");
    contextMenu.style.visibility = "";
    contextMenu.replaceChildren();
    currentContextMenuItems = [];
    contextMenuButtons = [];
    contextMenuActiveIndex = -1;
  };

  const requestContextMenuAt = (pageX: number, pageY: number) => {
    const gen = ++contextMenuGen;
    pendingContextMenuReq = { gen, tabId: activeTabId, url: currentUrl };
    backend.requestContextMenu(pageX, pageY);
  };

  const onContextMenu = (
    data: {
      x: number;
      y: number;
      linkUrl: string;
      selectionText: string;
      isEditable: boolean;
      canGoBack: boolean;
      canGoForward: boolean;
    },
    localViewAnchor?: { x: number; y: number },
  ) => {
    if (bareMode) return;
    if (!localViewAnchor) {
      if (
        !pendingContextMenuReq ||
        pendingContextMenuReq.gen !== contextMenuGen ||
        pendingContextMenuReq.tabId !== activeTabId ||
        pendingContextMenuReq.url !== currentUrl
      ) {
        return;
      }
    }
    closeSelectPopup(true);
    closeContextMenu();
    const originTabId = activeTabId;
    const originUrl = currentUrl;

    const groups: ContextMenuItemDef[][] = [];

    if (data.linkUrl && isSafeContextLink(data.linkUrl)) {
      const href = data.linkUrl;
      groups.push([
        {
          label: "Open link in new tab",
          action: () => {
            pendingTabSelectId = null;
            cursorRegions = null;
            lastHitPassThrough = false;
            localScrollX = 0;
            localScrollY = 0;
            resetClickTracking();
            resetViewZoomState();
            setLoadingUi(true, true);
            backend.tabCreate(href);
          },
        },
        {
          label: "Copy link address",
          action: () => {
            onClipboardCopy(href);
          },
        },
      ]);
    }

    const editGroup: ContextMenuItemDef[] = [];
    if (data.selectionText) {
      const sel = data.selectionText;
      editGroup.push({
        label: "Copy",
        shortcut: `${modSymbol}C`,
        action: () => {
          onClipboardCopy(sel);
        },
      });
    }
    if (data.isEditable) {
      editGroup.push({
        label: "Paste",
        shortcut: `${modSymbol}V`,
        action: () => {
          if (navigator.clipboard?.readText) {
            navigator.clipboard
              .readText()
              .then((text) => {
                if (text && activeTabId === originTabId && currentUrl === originUrl) {
                  backend.clipboardPaste(text);
                }
              })
              .catch(() => {});
          }
        },
      });
    }
    editGroup.push({
      label: "Select All",
      shortcut: `${modSymbol}A`,
      action: () => {
        backend.key(0, modBit, "KeyA", "a", "");
        backend.key(1, modBit, "KeyA", "a", "");
      },
    });
    groups.push(editGroup);

    groups.push([
      {
        label: "Back",
        shortcut: isMac ? "⌘[" : "Alt+←",
        disabled: !data.canGoBack,
        action: () => {
          setLoadingUi(true, true);
          backend.navAction(0);
        },
      },
      {
        label: "Forward",
        shortcut: isMac ? "⌘]" : "Alt+→",
        disabled: !data.canGoForward,
        action: () => {
          setLoadingUi(true, true);
          backend.navAction(1);
        },
      },
      {
        label: "Reload",
        shortcut: `${modSymbol}R`,
        action: () => {
          setLoadingUi(true, true);
          backend.navAction(2);
        },
      },
    ]);

    const labels: string[] = [];
    const buttons: HTMLButtonElement[] = [];
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g];
      if (group.length === 0) continue;
      if (buttons.length > 0) {
        const sep = document.createElement("div");
        sep.className = "context-menu-sep";
        sep.setAttribute("role", "separator");
        contextMenu.appendChild(sep);
      }
      for (const item of group) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "context-menu-item";
        btn.setAttribute("role", "menuitem");
        btn.tabIndex = -1;
        if (item.disabled) {
          btn.disabled = true;
          btn.classList.add("disabled");
          btn.setAttribute("aria-disabled", "true");
        }
        const labelSpan = document.createElement("span");
        labelSpan.className = "context-menu-label";
        labelSpan.textContent = item.label;
        btn.appendChild(labelSpan);
        if (item.shortcut) {
          const shortcutSpan = document.createElement("span");
          shortcutSpan.className = "context-menu-shortcut";
          shortcutSpan.textContent = item.shortcut;
          btn.appendChild(shortcutSpan);
        }
        const itemIdx = buttons.length;
        btn.addEventListener("pointerenter", () => {
          if (!btn.disabled) setContextMenuHighlight(itemIdx);
        });
        btn.addEventListener("pointerdown", (ev) => {
          ev.preventDefault();
        });
        btn.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (item.disabled) return;
          closeContextMenu();
          item.action();
          canvas.focus({ preventScroll: true });
        });
        contextMenu.appendChild(btn);
        labels.push(item.label);
        buttons.push(btn);
      }
    }

    currentContextMenuItems = labels;
    contextMenuButtons = buttons;
    contextMenuActiveIndex = -1;

    contextMenu.style.visibility = "hidden";
    contextMenu.classList.add("open");
    const vp = currentViewport();
    const anchor = localViewAnchor ?? pageToView(data.x, data.y);
    const menuW = contextMenu.offsetWidth || 210;
    const menuH = contextMenu.offsetHeight || 160;
    const margin = 6;
    const left = Math.max(margin, Math.min(anchor.x, vp.w - menuW - margin));
    const top = Math.max(margin, Math.min(anchor.y, vp.h - menuH - margin));
    contextMenu.style.left = `${Math.round(left)}px`;
    contextMenu.style.top = `${Math.round(top)}px`;
    contextMenu.style.visibility = "";
  };

  const uploadFilesToTab = async (
    backendDomNodeId: number,
    files: Array<{ name: string; dataBase64: string }>,
    targetTabId = activeTabId,
  ) => {
    const resp = await fetch("/api/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tab_id: targetTabId,
        backend_dom_node_id: backendDomNodeId,
        files: files.map((f) => ({ name: f.name, data_base64: f.dataBase64 })),
      }),
    });
    return resp.ok;
  };

  const onFileChooserOpened = (backendDomNodeId: number, multiple: boolean) => {
    const targetTabId = activeTabId;
    lastFileChooser = { backendDomNodeId, multiple };
    if (bareMode) return;
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = multiple;
    input.style.display = "none";
    input.addEventListener("change", async () => {
      const chosen = Array.from(input.files ?? []);
      input.remove();
      if (chosen.length === 0) return;
      const payload = await Promise.all(
        chosen.map(async (file) => ({
          name: file.name,
          dataBase64: uint8ToBase64(new Uint8Array(await file.arrayBuffer())),
        })),
      );
      await uploadFilesToTab(backendDomNodeId, payload, targetTabId);
    });
    document.body.appendChild(input);
    input.click();
  };

  const onDownloadReady = (downloadId: string, filename: string, sizeBytes: bigint) => {
    const sizeNum = Number(sizeBytes);
    lastDownload = { downloadId, filename, sizeBytes: sizeNum };
    const url = `/api/downloads/${encodeURIComponent(downloadId)}`;
    if (!bareMode) {
      downloadToast.innerHTML = "";
      const label = document.createElement("span");
      const kb = (sizeNum / 1024).toFixed(1);
      label.textContent = `Downloaded ${filename} (${kb} KB)`;
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.textContent = "Save again";
      downloadToast.append(label, link);
      downloadToast.classList.add("open");
      if (downloadToastTimer !== null) window.clearTimeout(downloadToastTimer);
      downloadToastTimer = window.setTimeout(() => downloadToast.classList.remove("open"), 7000);

      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  };

  let backend: ClientBackend;
  const initialVp = currentViewport();
  let sceneViewportW = initialVp.w;
  let sceneViewportH = initialVp.h;
  const viewZoom = new ViewZoomController(initialVp.w, initialVp.h);
  const currentSceneFit = (): SceneFit => {
    const vp = currentViewport();
    return computeSceneFit(vp.w, vp.h, sceneViewportW, sceneViewportH);
  };
  const viewToPage = (x: number, y: number) =>
    viewPointToScene(viewZoom.getState(), currentSceneFit(), x, y);
  const pageToView = (x: number, y: number) =>
    scenePointToView(viewZoom.getState(), currentSceneFit(), x, y);
  const onSceneViewport = (w: number, h: number) => {
    if (w > 0 && h > 0) {
      sceneViewportW = w;
      sceneViewportH = h;
    }
  };
  const syncViewZoom = (state: ViewZoomState, originX = 0, originY = 0) => {
    backend?.setViewZoom(state.scale, originX, originY, state.panX, state.panY);
  };
  let cancelTouchMomentum = () => {};
  const resetViewZoomState = () => {
    cancelTouchMomentum();
    const vp = currentViewport();
    viewZoom.setViewport(vp.w, vp.h);
    const next = viewZoom.reset();
    syncViewZoom(next, vp.w * 0.5, vp.h * 0.5);
    return next;
  };
  const audioPlayer = new BvsAudioPlayer();
  const a11yOverlay = new A11yOverlay(a11yRoot, (backendDomNodeId, action, value) => {
    backend.a11yAction(backendDomNodeId, action, value);
  });

  const tabElements = new Map<
    number,
    {
      item: HTMLDivElement;
      iconSlot: HTMLElement;
      titleEl: HTMLSpanElement;
      faviconUrl: string;
      isLoading: boolean;
    }
  >();

  let resetClickTracking = () => {};

  const selectTabOptimistic = (tabId: number) => {
    closeContextMenu();
    if (tabId === activeTabId && pendingTabSelectId === null) {
      canvas.focus();
      return;
    }
    pendingTabSelectId = tabId;
    pendingTabSelectAt = performance.now();
    activeTabId = tabId;
    cursorRegions = null;
    lastHitPassThrough = false;
    localScrollX = 0;
    localScrollY = 0;
    resetClickTracking();
    resetViewZoomState();
    for (const [id, entry] of tabElements.entries()) {
      entry.item.classList.toggle("active", id === tabId);
      entry.item.setAttribute("aria-selected", id === tabId ? "true" : "false");
    }
    const chosen = currentTabs.find((t) => t.tabId === tabId);
    if (chosen) {
      currentUrl = chosen.url;
      setLoadingUi(chosen.isLoading, chosen.isLoading);
      if (document.activeElement !== urlInput) {
        urlInput.value = chosen.url;
      }
      if (chosen.title) {
        document.title = chosen.title;
      }
    }
    backend.tabSelect(tabId);
    canvas.focus();
  };

  const createTabIcon = (
    isLoading: boolean,
    faviconUrl: string,
    onFallback?: (el: HTMLElement) => void,
  ): HTMLElement => {
    if (!isLoading && faviconUrl) {
      const img = document.createElement("img");
      img.className = "tab-favicon";
      img.src = faviconUrl;
      img.alt = "";
      img.decoding = "async";
      img.addEventListener("error", () => {
        const fallback = document.createElement("span");
        fallback.className = "tab-dot";
        img.replaceWith(fallback);
        onFallback?.(fallback);
      });
      return img;
    }
    const dot = document.createElement("span");
    dot.className = "tab-dot";
    return dot;
  };

  const renderTabBar = (nextActiveId: number, targets: TabInfo[]) => {
    const prevActiveId = activeTabId;
    allTargets = targets;
    const tabs = targets.filter((t) => t.kind === "tab");
    currentTabs = tabs;
    const stillExists =
      pendingTabSelectId !== null && targets.some((t) => t.tabId === pendingTabSelectId);
    const isBrandNewActiveTab =
      nextActiveId !== 0 && !tabElements.has(nextActiveId) && tabs.some((t) => t.tabId === nextActiveId);
    if (
      pendingTabSelectId !== null &&
      (nextActiveId === pendingTabSelectId ||
        isBrandNewActiveTab ||
        !stillExists ||
        performance.now() - pendingTabSelectAt > 1500)
    ) {
      pendingTabSelectId = null;
    }
    const displayActiveId = pendingTabSelectId ?? nextActiveId;
    activeTabId = displayActiveId;
    if (displayActiveId !== prevActiveId) {
      resetClickTracking();
      closeContextMenu();
      viewZoom.reset();
      cancelTouchMomentum();
    }

    const aliveIds = new Set<number>();
    for (const tab of tabs) {
      aliveIds.add(tab.tabId);
      let entry = tabElements.get(tab.tabId);
      if (!entry) {
        const item = document.createElement("div");
        item.className = "tab-item";
        item.dataset.tabId = String(tab.tabId);
        item.setAttribute("role", "tab");
        item.tabIndex = 0;

        const titleEl = document.createElement("span");
        titleEl.className = "tab-title";
        titleEl.textContent = tab.title || tab.url || "New Tab";

        const closeBtn = document.createElement("button");
        closeBtn.className = "tab-close";
        closeBtn.type = "button";
        closeBtn.title = "Close tab";
        closeBtn.textContent = "×";
        const triggerClose = () => {
          pendingTabSelectId = null;
          backend.tabClose(tab.tabId);
        };
        closeBtn.addEventListener("pointerdown", (ev) => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          ev.preventDefault();
          triggerClose();
        });
        closeBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (ev.detail !== 0) return;
          triggerClose();
        });

        item.addEventListener("pointerdown", (ev) => {
          if (ev.button === 1) {
            ev.preventDefault();
            triggerClose();
            return;
          }
          if (ev.button !== 0) return;
          if ((ev.target as HTMLElement | null)?.closest(".tab-close")) return;
          ev.preventDefault();
          selectTabOptimistic(tab.tabId);
        });
        item.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            selectTabOptimistic(tab.tabId);
          }
        });

        entry = {
          item,
          iconSlot: document.createElement("span"),
          titleEl,
          faviconUrl: tab.faviconUrl,
          isLoading: tab.isLoading,
        };
        const createdEntry = entry;
        createdEntry.iconSlot = createTabIcon(tab.isLoading, tab.faviconUrl, (fb) => {
          createdEntry.iconSlot = fb;
        });

        item.append(createdEntry.iconSlot, titleEl, closeBtn);
        tabElements.set(tab.tabId, createdEntry);
      } else {
        const nextTitle = tab.title || tab.url || "New Tab";
        if (entry.titleEl.textContent !== nextTitle) {
          entry.titleEl.textContent = nextTitle;
        }
        if (entry.isLoading !== tab.isLoading || entry.faviconUrl !== tab.faviconUrl) {
          const existingEntry = entry;
          const nextIcon = createTabIcon(tab.isLoading, tab.faviconUrl, (fb) => {
            existingEntry.iconSlot = fb;
          });
          entry.iconSlot.replaceWith(nextIcon);
          entry.iconSlot = nextIcon;
          entry.faviconUrl = tab.faviconUrl;
          entry.isLoading = tab.isLoading;
        }
      }
      const isAct = tab.tabId === displayActiveId;
      entry.item.classList.toggle("active", isAct);
      entry.item.setAttribute("aria-selected", isAct ? "true" : "false");
      entry.item.classList.toggle("loading", tab.isLoading);
      const tooltip = tab.url || tab.title;
      if (entry.item.title !== tooltip) entry.item.title = tooltip;
    }

    for (const [id, entry] of tabElements.entries()) {
      if (!aliveIds.has(id)) {
        entry.item.remove();
        tabElements.delete(id);
      }
    }

    // Reorder/append only if DOM child sequence actually differs (preserves pointer capture & hover!).
    let cursorNode: ChildNode | null = tabListEl.firstChild;
    for (const tab of tabs) {
      const el = tabElements.get(tab.tabId)!.item;
      if (cursorNode === el) {
        cursorNode = cursorNode.nextSibling;
      } else {
        tabListEl.insertBefore(el, cursorNode);
      }
    }
    chromeUi?.onTabsUpdate(targets, displayActiveId);
  };

  chromeUi = new ChromeUiController(
    {
      getActiveTabId: () => activeTabId,
      getTabs: () => currentTabs,
      getAllTargets: () => allTargets,
      getCurrentUrl: () => currentUrl,
      getCurrentTitle: () => currentTitle,
      navigate: (url) => backend?.navigate(url),
      navAction: (action) => backend?.navAction(action),
      tabCreate: (url) => backend?.tabCreate(url),
      tabSelect: (tabId) => selectTabOptimistic(tabId),
      tabClose: (tabId) => backend?.tabClose(tabId),
      focusUrlBar: () => {
        urlInput.focus();
        urlInput.select();
      },
      toggleHud: () => btnHud.click(),
      getViewport: () => refreshViewportMetrics(),
      applyLocalResize: () => {
        const vp = refreshViewportMetrics();
        viewZoom.reset();
        viewZoom.setViewport(vp.w, vp.h);
        backend?.resize(vp.w, vp.h, vp.dpr);
        backend?.setViewZoom(1, vp.w * 0.5, vp.h * 0.5, 0, 0);
        return vp;
      },
    },
    bareMode,
  );

  if (useWorker) {
    const offscreen = canvas.transferControlToOffscreen();
    const worker = new Worker(new URL("./renderer/worker.ts", import.meta.url), {
      type: "module",
    });
    let cachedStats: ReturnType<ClientBackend["latestStats"]> = null;
    let nextCaptureId = 1;
    const pendingCaptures = new Map<number, (png: Uint8Array | null) => void>();
    const sendToWorker = (msg: MainToWorkerMsg, transfer?: Transferable[]) => {
      if (transfer) worker.postMessage(msg, transfer);
      else worker.postMessage(msg);
    };

    worker.addEventListener("message", (ev: MessageEvent<WorkerToMainMsg>) => {
      const msg = ev.data;
      if (msg.type === "status") onStatus(msg.connected, msg.transport);
      else if (msg.type === "pageMeta") onPageMeta(msg);
      else if (msg.type === "stats") {
        cachedStats = {
          render: msg.render,
          net: msg.net,
          localScrollY: msg.localScrollY,
          serverScrollY: msg.serverScrollY,
        };
      } else if (msg.type === "pngCaptured") {
        const resolve = pendingCaptures.get(msg.reqId);
        if (resolve) {
          pendingCaptures.delete(msg.reqId);
          resolve(msg.png);
        }
      } else if (msg.type === "clipboardCopy") {
        onClipboardCopy(msg.text);
      } else if (msg.type === "tabList") {
        renderTabBar(msg.activeTabId, msg.tabs);
      } else if (msg.type === "a11yTree") {
        if (!bareMode) {
          a11yOverlay.update(msg.treeSeq, msg.focusedNodeId, msg.nodes);
        }
      } else if (msg.type === "audioChunk") {
        audioPlayer.enqueue(
          msg.streamId,
          msg.codec,
          msg.sampleRate,
          msg.channels,
          msg.timestampUs,
          msg.data,
        );
      } else if (msg.type === "findResult") {
        onFindResult(msg.activeMatch, msg.totalMatches);
      } else if (msg.type === "selectPopup") {
        onSelectPopup(msg.rect, msg.selectedIndex, msg.options);
      } else if (msg.type === "fileChooserOpened") {
        onFileChooserOpened(msg.backendDomNodeId, msg.multiple);
      } else if (msg.type === "downloadReady") {
        onDownloadReady(msg.downloadId, msg.filename, msg.sizeBytes);
      } else if (msg.type === "cursorRegions") {
        onCursorRegions(msg.scrollX, msg.scrollY, msg.regions);
      } else if (msg.type === "contextMenu") {
        onContextMenu(msg);
      } else if (msg.type === "scrollSync") {
        onScrollSync(msg.localX, msg.localY);
      } else if (msg.type === "sceneViewport") {
        onSceneViewport(msg.viewportW, msg.viewportH);
      } else if (msg.type === "selfNested") {
        onSelfNested();
      } else if (msg.type === "error") {
        hud.textContent = `Worker error: ${msg.message}`;
      }
    });

    sendToWorker(
      {
        type: "init",
        canvas: offscreen,
        wsUrl: wsEndpoint(),
        wtUrl,
        wtCertHashBase64,
        initialNetProfile: netSelect.value,
        initialRoute,
        viewportW: initialVp.w,
        viewportH: initialVp.h,
        dpr: initialVp.dpr,
        clientToken,
      },
      [offscreen],
    );

    backend = {
      resize: (viewportW, viewportH, dpr) =>
        sendToWorker({ type: "resize", viewportW, viewportH, dpr }),
      navigate: (url) => sendToWorker({ type: "navigate", url }),
      navAction: (action) => sendToWorker({ type: "navAction", action }),
      setNetProfile: (profileId) => sendToWorker({ type: "setNetProfile", profileId }),
      pointer: (kind, button, x, y, modifiers) =>
        sendToWorker({ type: "pointer", kind, button, x, y, modifiers }),
      wheel: (x, y, deltaX, deltaY) => sendToWorker({ type: "wheel", x, y, deltaX, deltaY }),
      fling: (x, y, vx, vy) => {
        sendToWorker({ type: "fling", x, y, vx, vy });
        return true;
      },
      cancelFling: () => sendToWorker({ type: "cancelFling" }),
      key: (kind, modifiers, code, key, text) =>
        sendToWorker({ type: "key", kind, modifiers, code, key, text }),
      clipboardPaste: (text) => sendToWorker({ type: "clipboardPaste", text }),
      tabCreate: (url = "") => sendToWorker({ type: "tabCreate", url }),
      tabSelect: (tabId) => sendToWorker({ type: "tabSelect", tabId }),
      tabClose: (tabId) => sendToWorker({ type: "tabClose", tabId }),
      a11yAction: (backendDomNodeId, action, value = "") =>
        sendToWorker({ type: "a11yAction", backendDomNodeId, action, value }),
      findInPage: (query, forward, next) =>
        sendToWorker({ type: "findInPage", query, forward, next }),
      selectOption: (index) => sendToWorker({ type: "selectOption", index }),
      requestContextMenu: (x, y) => sendToWorker({ type: "contextMenuRequest", x, y }),
      setViewZoom: (scale, originX, originY, panX, panY) =>
        sendToWorker({ type: "setViewZoom", scale, originX, originY, panX, panY }),
      resetBench: () => sendToWorker({ type: "resetBench" }),
      setPaused: (paused) => sendToWorker({ type: "setPaused", paused }),
      capturePng: () =>
        new Promise((resolve) => {
          const reqId = nextCaptureId++;
          pendingCaptures.set(reqId, resolve);
          sendToWorker({ type: "capturePng", reqId });
        }),
      latestStats: () => cachedStats,
    };
  } else {
    const renderer = await BrowsishRenderer.create(canvas, "MainThread", false, forceSoftware);
    renderer.resize(initialVp.w, initialVp.h, initialVp.dpr);
    let inputSeq = 0n;

    const ws = new BvsAutoTransport(wsEndpoint(), wtUrl, wtCertHashBase64, netSelect.value, {
      onOpen: () => {
        onStatus(true, ws.kind());
        const vp = currentViewport();
        ws.send(
          encodeClientHello(vp.w, vp.h, vp.dpr, `browsish-web-canvaskit#${clientToken}`),
        );
        if (initialRoute) {
          ws.send(encodeNavigate(initialRoute));
          initialRoute = null;
        }
      },
      onClose: () => onStatus(false, ws.kind()),
      onFatalClose: () => onSelfNested(),
      onMessage: (msg, byteLen, decodeMs) => {
        renderer.recordWireBytes(byteLen, decodeMs);
        renderer.handleMessage(msg);
        if (msg.kind === "PageMeta") onPageMeta(msg);
        else if (msg.kind === "ClipboardCopy") onClipboardCopy(msg.text);
        else if (msg.kind === "TabList") {
          if (msg.activeTabId !== activeTabId) {
            renderer.scroll.reset();
            renderer.resetViewZoom();
          }
          renderTabBar(msg.activeTabId, msg.tabs);
        } else if (msg.kind === "AccessibilityTree" && !bareMode) {
          a11yOverlay.update(msg.treeSeq, msg.focusedNodeId, msg.nodes);
        } else if (msg.kind === "AudioChunk") {
          audioPlayer.enqueue(
            msg.streamId,
            msg.codec,
            msg.sampleRate,
            msg.channels,
            msg.timestampUs,
            msg.data,
          );
        } else if (msg.kind === "FindResult") {
          onFindResult(msg.activeMatch, msg.totalMatches);
        } else if (msg.kind === "SelectPopup") {
          onSelectPopup(msg.rect, msg.selectedIndex, msg.options);
        } else if (msg.kind === "FileChooserOpened") {
          onFileChooserOpened(msg.backendDomNodeId, msg.multiple);
        } else if (msg.kind === "DownloadReady") {
          onDownloadReady(msg.downloadId, msg.filename, msg.sizeBytes);
        } else if (msg.kind === "CursorRegions") {
          onCursorRegions(msg.scrollX, msg.scrollY, msg.regions);
        } else if (msg.kind === "ContextMenu") {
          onContextMenu(msg);
        } else if (msg.kind === "SceneFrame") {
          onSceneViewport(msg.viewportW, msg.viewportH);
          const sc = renderer.scroll.documentScrollOffsets();
          onScrollSync(sc.localX, sc.localY);
        }
      },
    });

    const scrollCoalescer = new ScrollWireCoalescer((ev) => {
      ws.send(
        encodeScrollEvent(
          ev.seq,
          ev.scrollId,
          ev.x,
          ev.y,
          ev.deltaX,
          ev.deltaY,
          ev.predX,
          ev.predY,
        ),
      );
    });

    const applyMainWheelDelta = (x: number, y: number, deltaX: number, deltaY: number) => {
      const scrollId = renderer.scroll.hitTest(x, y);
      if (scrollId === null) return;
      inputSeq += 1n;
      const pred = renderer.scroll.applyLocalDelta(scrollId, deltaX, deltaY, inputSeq);
      if (pred.changed) {
        renderer.noteLocalScroll();
        renderer.markDirty();
        const sc = renderer.scroll.documentScrollOffsets();
        onScrollSync(sc.localX, sc.localY);
      }
      scrollCoalescer.enqueue({
        seq: inputSeq,
        scrollId,
        x,
        y,
        deltaX,
        deltaY,
        predX: pred.x,
        predY: pred.y,
      });
    };
    renderer.setKineticStepHandler(applyMainWheelDelta);

    backend = {
      resize: (w, h, dpr) => {
        renderer.resize(w, h, dpr);
        ws.send(encodeViewportResize(w, h, dpr));
      },
      navigate: (url) => ws.send(encodeNavigate(url)),
      navAction: (action) => ws.send(encodeNavAction(action)),
      setNetProfile: (profileId) => {
        ws.setNetProfile(profileId);
      },
      pointer: (kind, button, x, y, modifiers) => {
        inputSeq += 1n;
        ws.send(encodePointerEvent(inputSeq, kind, button, x, y, modifiers));
      },
      wheel: applyMainWheelDelta,
      fling: (x, y, vx, vy) => renderer.startFling(x, y, vx, vy),
      cancelFling: () => renderer.cancelFling(),
      key: (kind, modifiers, code, key, text) => {
        inputSeq += 1n;
        ws.send(encodeKeyEvent(inputSeq, kind, modifiers, code, key, text));
      },
      clipboardPaste: (text) => ws.send(encodeClipboardPaste(text)),
      tabCreate: (url = "") => {
        scrollCoalescer.reset();
        renderer.cancelFling();
        renderer.scroll.reset();
        renderer.resetViewZoom();
        ws.send(encodeTabCreate(url));
      },
      tabSelect: (tabId) => {
        scrollCoalescer.reset();
        renderer.cancelFling();
        renderer.scroll.reset();
        renderer.resetViewZoom();
        ws.send(encodeTabSelect(tabId));
      },
      tabClose: (tabId) => {
        ws.send(encodeTabClose(tabId));
      },
      a11yAction: (backendDomNodeId, action, value = "") =>
        ws.send(encodeA11yAction(backendDomNodeId, action, value)),
      findInPage: (query, forward, next) =>
        ws.send(encodeFindInPage(query, forward, next)),
      selectOption: (index) => ws.send(encodeSelectOption(index)),
      requestContextMenu: (x, y) => ws.send(encodeContextMenuRequest(x, y)),
      setViewZoom: (scale, originX, originY, panX, panY) => {
        if (typeof panX === "number" && typeof panY === "number") {
          renderer.setViewZoomState(scale, panX, panY);
        } else {
          renderer.setViewZoom(scale, originX, originY);
        }
      },
      resetBench: () => renderer.resetPeaks(),
      setPaused: (paused) => ws.setPaused(paused),
      capturePng: async () => renderer.capturePng(),
      latestStats: () => {
        const sc = renderer.scroll.primaryScrollOffsets();
        return {
          render: renderer.getStats(),
          net: ws.getNetStats(),
          localScrollY: Math.round(sc.localY),
          serverScrollY: Math.round(sc.serverY),
        };
      },
    };
  }

  const backgroundPause = new BackgroundPause({
    isHidden: () => document.visibilityState === "hidden",
    isAudible: () => audioPlayer.isAudible(),
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (handle) => window.clearTimeout(handle as number),
    setPaused: (paused) => {
      backend.setPaused(paused);
      chromeUi?.setPaused(paused);
    },
  });
  document.addEventListener("visibilitychange", () => backgroundPause.visibilityChanged());

  const setZoom = (scale: number, originX?: number, originY?: number): ViewZoomState => {
    const vp = currentViewport();
    viewZoom.setViewport(vp.w, vp.h);
    const ox = originX ?? vp.w * 0.5;
    const oy = originY ?? vp.h * 0.5;
    const next = viewZoom.setZoom(scale, ox, oy);
    syncViewZoom(next, ox, oy);
    return next;
  };
  const applyZoomFactor = (
    factor: number,
    originX: number,
    originY: number,
    panDx = 0,
    panDy = 0,
  ): ViewZoomState => {
    closeContextMenu();
    const vp = currentViewport();
    viewZoom.setViewport(vp.w, vp.h);
    const next = viewZoom.zoomByFactor(factor, originX, originY, panDx, panDy);
    syncViewZoom(next, originX, originY);
    return next;
  };
  const stepZoom = (direction: 1 | -1): ViewZoomState => {
    const vp = currentViewport();
    viewZoom.setViewport(vp.w, vp.h);
    const ox = vp.w * 0.5;
    const oy = vp.h * 0.5;
    const next = viewZoom.zoomStep(direction, ox, oy);
    syncViewZoom(next, ox, oy);
    return next;
  };

  (window as unknown as Record<string, unknown>).__browsish = {
    navigate: (url: string) => {
      if (!url.trim()) return;
      setLoadingUi(true, true);
      backend.navigate(url);
    },
    tabCreate: (url = "") => {
      pendingTabSelectId = null;
      setLoadingUi(true, true);
      backend.tabCreate(url);
    },
    tabSelect: (tabId: number) => selectTabOptimistic(tabId),
    tabClose: (tabId: number) => {
      pendingTabSelectId = null;
      backend.tabClose(tabId);
    },
    findInPage: (query: string, forward = true, next = false) =>
      backend.findInPage(query, forward, next),
    selectOption: (index: number) => {
      backend.selectOption(index);
      closeSelectPopup(false);
    },
    requestContextMenu: (x: number, y: number) => requestContextMenuAt(x, y),
    setZoom: (scale: number, originX?: number, originY?: number) => setZoom(scale, originX, originY),
    resetZoom: () => resetViewZoomState(),
    viewToPage: (x: number, y: number) => viewToPage(x, y),
    uploadFiles: (
      backendDomNodeId: number,
      files: Array<{ name: string; dataBase64: string }>,
    ) => uploadFilesToTab(backendDomNodeId, files),
    capturePngBase64: async () => {
      const png = await backend.capturePng();
      return png ? uint8ToBase64(png) : "";
    },
    getState: () => {
      const latest = backend.latestStats();
      const s = latest?.render;
      const a11y = a11yOverlay.getStats();
      const z = viewZoom.getState();
      return {
        connected: isConnected,
        transport: activeTransport,
        url: currentUrl,
        cursor: canvas.style.cursor || "default",
        cursorRegionsCount: cursorRegions?.regions.length ?? 0,
        zoomScale: z.scale,
        zoomPanX: z.panX,
        zoomPanY: z.panY,
        isLoading: isPageLoading,
        activeTabId,
        tabs: currentTabs,
        a11yNodeCount: a11y.nodeCount,
        a11yTreeSeq: a11y.treeSeq,
        findResult: lastFindResult,
        selectPopupOpen: selectPopup.classList.contains("open"),
        selectOptionCount: selectPopup.querySelectorAll(".select-option").length,
        contextMenuOpen: contextMenu.classList.contains("open"),
        contextMenuItems: [...currentContextMenuItems],
        lastFileChooser,
        lastDownload,
        frameSeq: Number(s?.frameSeq ?? 0n),
        wireBytesTotal: s?.wireBytesTotal ?? 0,
        fontsCached: s?.fontsCached ?? 0,
        imagesCached: s?.imagesCached ?? 0,
        picturesCached: s?.picturesCached ?? 0,
        lastSceneLayers: s?.lastSceneLayers ?? 0,
        externalTexturesCached: s?.externalTexturesCached ?? 0,
        externalVideoFramesReceived: s?.externalVideoFramesReceived ?? 0,
        externalVideoFramesDecoded: s?.externalVideoFramesDecoded ?? 0,
        lastExternalVideoCodec: s?.lastExternalVideoCodec ?? -1,
        audio: audioPlayer.getStats(),
      };
    },
  };

  (window as unknown as Record<string, unknown>).__browsishBench = {
    reset: () => {
      mainRafDeltas.length = 0;
      mainJankFrames = 0;
      mainMaxGapMs = 0;
      lastMainRaf = performance.now();
      backend.resetBench();
    },
    snapshot: () => {
      const latest = backend.latestStats();
      const s = latest?.render;
      return {
        mode: s?.mode ?? (useWorker ? "OffscreenWorker" : "MainThread"),
        backend: s?.backend ?? "unknown",
        samples: mainRafDeltas.length,
        mainP50Ms: Number(percentile(mainRafDeltas, 50).toFixed(2)),
        mainP95Ms: Number(percentile(mainRafDeltas, 95).toFixed(2)),
        mainMaxMs: Number(mainMaxGapMs.toFixed(2)),
        mainJankFrames,
        renderP95Ms: Number((s?.renderP95Ms ?? 0).toFixed(2)),
        renderMaxMs: Number((s?.renderMaxMs ?? 0).toFixed(2)),
        renderJankFrames: s?.renderJankFrames ?? 0,
        peakCompileMs: Number((s?.peakCompileMs ?? 0).toFixed(2)),
        peakImageDecodeMs: Number((s?.peakImageDecodeMs ?? 0).toFixed(2)),
        peakWireDecodeMs: Number((s?.peakWireDecodeMs ?? 0).toFixed(2)),
        peakCompositeMs: Number((s?.peakCompositeMs ?? 0).toFixed(2)),
        wireDecodeMs: Number((s?.lastWireDecodeMs ?? 0).toFixed(2)),
        compositeMs: Number((s?.lastCompositeMs ?? 0).toFixed(2)),
        fps: s?.fps ?? 0,
        wireKBps: Number(((s?.wireBytesPerSec ?? 0) / 1024).toFixed(1)),
      };
    },
  };

  // Viewport resize & mobile rotation sync (handles iOS Safari/PWA delayed safe-area & 100dvh settle)
  let lastAppliedW = initialVp.w;
  let lastAppliedH = initialVp.h;
  let lastAppliedDpr = initialVp.dpr;
  let lastOrientationLandscape = initialVp.w >= initialVp.h;
  let rotationSettleTimers: number[] = [];

  const syncViewportResize = (force = false) => {
    const vp = refreshViewportMetrics();
    if (vp.w <= 0 || vp.h <= 0) return;
    const isLandscape = vp.w >= vp.h;
    const orientationChanged = isLandscape !== lastOrientationLandscape;
    const dimsChanged =
      vp.w !== lastAppliedW ||
      vp.h !== lastAppliedH ||
      Math.abs(vp.dpr - lastAppliedDpr) > 0.001;

    if (!force && !dimsChanged && !orientationChanged) return;

    lastAppliedW = vp.w;
    lastAppliedH = vp.h;
    lastAppliedDpr = vp.dpr;
    lastOrientationLandscape = isLandscape;

    closeContextMenu();
    if (orientationChanged) {
      cancelTouchMomentum();
      closeSelectPopup(true);
      viewZoom.setViewport(vp.w, vp.h);
      const reset = viewZoom.reset();
      backend.resize(vp.w, vp.h, vp.dpr);
      syncViewZoom(reset, vp.w * 0.5, vp.h * 0.5);
      return;
    }

    const nextZoom = viewZoom.setViewport(vp.w, vp.h);
    backend.resize(vp.w, vp.h, vp.dpr);
    if (nextZoom.scale !== 1 || nextZoom.panX !== 0 || nextZoom.panY !== 0) {
      syncViewZoom(nextZoom, vp.w * 0.5, vp.h * 0.5);
    }
  };

  const scheduleSettledRotationResize = () => {
    for (const id of rotationSettleTimers) {
      window.clearTimeout(id);
    }
    rotationSettleTimers = [];
    syncViewportResize(false);
    window.requestAnimationFrame(() => syncViewportResize(false));
    for (const delayMs of [120, 350]) {
      rotationSettleTimers.push(
        window.setTimeout(() => syncViewportResize(false), delayMs),
      );
    }
  };

  const ro = new ResizeObserver(() => {
    syncViewportResize(false);
  });
  ro.observe(wrap);
  window.addEventListener("resize", () => syncViewportResize(false), { passive: true });
  window.visualViewport?.addEventListener("resize", () => syncViewportResize(false), {
    passive: true,
  });
  window.addEventListener("orientationchange", scheduleSettledRotationResize, {
    passive: true,
  });
  window.screen?.orientation?.addEventListener?.("change", scheduleSettledRotationResize);

  // Browser chrome controls
  const triggerNewTab = () => {
    closeContextMenu();
    pendingTabSelectId = null;
    cursorRegions = null;
    lastHitPassThrough = false;
    localScrollX = 0;
    localScrollY = 0;
    resetClickTracking();
    resetViewZoomState();
    setLoadingUi(true, true);
    backend.tabCreate("");
    urlInput.focus();
    urlInput.select();
  };
  btnNewTab.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    triggerNewTab();
  });
  btnNewTab.addEventListener("click", (e) => {
    if (e.detail !== 0) return;
    triggerNewTab();
  });
  urlForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const target = urlInput.value.trim();
    if (!target) return;
    setLoadingUi(true, true);
    backend.navigate(target);
    canvas.focus();
  });
  btnBack.addEventListener("click", () => {
    setLoadingUi(true, true);
    backend.navAction(0);
  });
  btnFwd.addEventListener("click", () => {
    setLoadingUi(true, true);
    backend.navAction(1);
  });
  btnReload.addEventListener("click", () => {
    setLoadingUi(true, true);
    backend.navAction(2);
  });
  netSelect.addEventListener("change", () => {
    backend.setNetProfile(netSelect.value);
    canvas.focus();
  });

  // Pointer forwarding with client-side click-count tracking (immune to network jitter),
  // live held-button bitmask propagation, 0ms local CursorRegions hit-testing, and
  // leading-edge pointermove coalescing.
  let lastDownTimeMs = 0;
  let lastDownX = 0;
  let lastDownY = 0;
  let lastDownButton = -1;
  let localClickCount = 0;
  resetClickTracking = () => {
    localClickCount = 0;
    lastDownTimeMs = 0;
    lastDownButton = -1;
  };
  let pendingMove: { x: number; y: number; buttons: number; modifiers: number } | null = null;
  let moveRafId = 0;
  let lastMoveSentAt = 0;

  const dispatchMove = (m: { x: number; y: number; buttons: number; modifiers: number }) => {
    lastMoveSentAt = performance.now();
    // Bit 7 set on Move carries the exact live e.buttons bitmask (bits 0..2).
    backend.pointer(0, 0x80 | (m.buttons & 0x07), m.x, m.y, m.modifiers);
  };

  const flushPendingMove = () => {
    if (moveRafId) {
      cancelAnimationFrame(moveRafId);
      moveRafId = 0;
    }
    if (!pendingMove) return;
    const m = pendingMove;
    pendingMove = null;
    dispatchMove(m);
  };

  // Mobile soft-keyboard proxy (focused synchronously on touch taps inside text cursor regions)
  const focusMobileKeyboard = () => {
    if (!mobileKbd || bareMode) return;
    mobileKbd.value = "";
    mobileKbd.focus({ preventScroll: true });
  };
  const blurMobileKeyboard = () => {
    if (!mobileKbd) return;
    if (document.activeElement === mobileKbd) {
      mobileKbd.blur();
    }
  };
  const sendTapKey = (code: string, key: string, text = "") => {
    backend.key(0, 0, code, key, text);
    backend.key(1, 0, code, key, "");
  };
  const commitMobileText = (text: string) => {
    if (!text) return;
    if (text.length === 1) {
      sendTapKey("", text, text);
    } else {
      backend.clipboardPaste(text);
    }
  };
  if (mobileKbd) {
    let isMobileComposing = false;
    mobileKbd.addEventListener("compositionstart", () => {
      isMobileComposing = true;
    });
    mobileKbd.addEventListener("compositionend", (e) => {
      isMobileComposing = false;
      const committed = e.data || mobileKbd.value;
      mobileKbd.value = "";
      if (committed) commitMobileText(committed);
    });
    mobileKbd.addEventListener("beforeinput", (e) => {
      if (isMobileComposing || e.inputType === "insertCompositionText") return;
      if (e.inputType === "deleteContentBackward") {
        e.preventDefault();
        sendTapKey("Backspace", "Backspace");
        return;
      }
      if (e.inputType === "deleteContentForward") {
        e.preventDefault();
        sendTapKey("Delete", "Delete");
        return;
      }
      if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") {
        e.preventDefault();
        sendTapKey("Enter", "Enter");
        return;
      }
      if (e.inputType === "insertFromPaste" && e.data) {
        e.preventDefault();
        backend.clipboardPaste(e.data);
        return;
      }
      if (e.inputType === "insertText" && e.data) {
        e.preventDefault();
        commitMobileText(e.data);
      }
    });
    mobileKbd.addEventListener("input", () => {
      if (isMobileComposing) return;
      const val = mobileKbd.value;
      if (!val) return;
      mobileKbd.value = "";
      commitMobileText(val);
    });
    const MOBILE_SPECIAL_KEYS = new Set([
      "Backspace",
      "Delete",
      "Enter",
      "Tab",
      "Escape",
      "ArrowLeft",
      "ArrowRight",
      "ArrowUp",
      "ArrowDown",
      "Home",
      "End",
    ]);
    mobileKbd.addEventListener("keydown", (e) => {
      if (isMobileComposing || e.isComposing) return;
      if (MOBILE_SPECIAL_KEYS.has(e.key)) {
        e.preventDefault();
        sendTapKey(e.code || e.key, e.key);
        if (e.key === "Escape") {
          blurMobileKeyboard();
          canvas.focus({ preventScroll: true });
        }
      }
    });
  }

  // Unified scroll dispatch: when zoomed in (>1x), pan the crisp vector view first,
  // then overflow any remaining scroll delta into remote 120fps page scrolling.
  const handleScrollDelta = (rawX: number, rawY: number, deltaX: number, deltaY: number) => {
    const fit = currentSceneFit();
    const fitScale = fit.scale > 0 ? fit.scale : 1;
    if (!viewZoom.isZoomed()) {
      const pagePt = viewToPage(rawX, rawY);
      lastPointerX = pagePt.x;
      lastPointerY = pagePt.y;
      const sx = deltaX / fitScale;
      const sy = deltaY / fitScale;
      if (Math.abs(sx) > 0.01 || Math.abs(sy) > 0.01) {
        backend.wheel(pagePt.x, pagePt.y, sx, sy);
      }
      return;
    }
    const vp = currentViewport();
    viewZoom.setViewport(vp.w, vp.h);
    const { remDeltaX, remDeltaY, panned } = viewZoom.consumeScrollPan(deltaX, deltaY);
    if (panned) {
      syncViewZoom(viewZoom.getState(), rawX, rawY);
    }
    const pagePt = viewToPage(rawX, rawY);
    lastPointerX = pagePt.x;
    lastPointerY = pagePt.y;
    const sx = remDeltaX / fitScale;
    const sy = remDeltaY / fitScale;
    if (Math.abs(sx) > 0.01 || Math.abs(sy) > 0.01) {
      backend.wheel(pagePt.x, pagePt.y, sx, sy);
    }
  };

  // Touch gesture recognizer: 1:1 finger scroll + inertial momentum fling,
  // two-finger pinch-zoom + pan, tap + soft-keyboard proxy, and 520ms long-press contextmenu.
  const touchController = new TouchController(canvas, {
    onTouchStart: () => {
      flushPendingMove();
      closeSelectPopup(true);
      closeContextMenu();
      audioPlayer.unlock();
    },
    onTap: (rawX, rawY, clickCount) => {
      flushPendingMove();
      audioPlayer.unlock();
      const { x, y } = viewToPage(rawX, rawY);
      lastPointerX = x;
      lastPointerY = y;
      const hit = hitTestLocalCursor(x, y);
      if (hit) {
        lastHitPassThrough = hit.passThrough;
        setCanvasCursor(CURSOR_CSS[hit.cursor] ?? "default");
      }
      const wireBtn = (0 & 0x0f) | ((Math.max(1, clickCount) & 0x03) << 4);
      backend.pointer(0, 0x80, x, y, 0);
      backend.pointer(1, wireBtn, x, y, 0);
      backend.pointer(2, wireBtn, x, y, 0);
      const isEditableRegion = hit !== null ? hit.editable : false;
      if (isEditableRegion) {
        focusMobileKeyboard();
      } else {
        blurMobileKeyboard();
        canvas.focus({ preventScroll: true });
      }
    },
    onScroll: (rawX, rawY, deltaX, deltaY) => {
      handleScrollDelta(rawX, rawY, deltaX, deltaY);
    },
    onFling: (rawX, rawY, vx, vy) => {
      if (viewZoom.isZoomed()) return false;
      return backend.fling(rawX, rawY, vx, vy);
    },
    onCancelFling: () => {
      backend.cancelFling();
    },
    onPinch: (scaleFactor, originX, originY, panDx, panDy) => {
      applyZoomFactor(scaleFactor, originX, originY, panDx, panDy);
    },
    isZoomed: () => viewZoom.isZoomed(),
    onResetZoom: () => {
      resetViewZoomState();
    },
  });
  cancelTouchMomentum = () => {
    touchController.cancelMomentum();
    touchController.resetTapTracking();
  };

  // Mobile edge-swipe back/forward & pull-to-refresh at scroll top
  {
    let swipeStart: { x: number; y: number; edge: "left" | "right" | "top" | null } | null = null;
    canvas.addEventListener(
      "touchstart",
      (ev) => {
        if (ev.touches.length !== 1 || viewZoom.isZoomed()) {
          swipeStart = null;
          return;
        }
        const t = ev.touches[0];
        const rect = getCanvasRect();
        const x = t.clientX - rect.left;
        const y = t.clientY - rect.top;
        const edge =
          x <= 24
            ? "left"
            : x >= rect.width - 24
              ? "right"
              : localScrollY <= 2 && y <= 140
                ? "top"
                : null;
        swipeStart = edge ? { x, y, edge } : null;
      },
      { passive: true },
    );
    canvas.addEventListener(
      "touchend",
      (ev) => {
        if (!swipeStart || ev.changedTouches.length !== 1) return;
        const t = ev.changedTouches[0];
        const rect = getCanvasRect();
        const dx = t.clientX - rect.left - swipeStart.x;
        const dy = t.clientY - rect.top - swipeStart.y;
        const edge = swipeStart.edge;
        swipeStart = null;
        if (edge === "left" && dx > 75 && Math.abs(dy) < 60 && !btnBack.disabled) {
          backend.navAction(0);
        } else if (edge === "right" && dx < -75 && Math.abs(dy) < 60 && !btnFwd.disabled) {
          backend.navAction(1);
        } else if (edge === "top" && dy > 110 && Math.abs(dx) < 55 && localScrollY <= 2) {
          backend.navAction(2);
        }
      },
      { passive: true },
    );
  }

  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return;
    const rect = getCanvasRect();
    const { x, y } = viewToPage(e.clientX - rect.left, e.clientY - rect.top);
    const now = performance.now();
    lastPointerX = x;
    lastPointerY = y;
    lastPointerMoveAt = now;
    isPointerDragging = e.buttons !== 0;
    if (!isPointerDragging) {
      applyLocalCursor(x, y);
    }
    const move = {
      x,
      y,
      buttons: e.buttons,
      modifiers: modifiersFromEvent(e),
    };
    if (!moveRafId && now - lastMoveSentAt >= 8) {
      pendingMove = null;
      dispatchMove(move);
      return;
    }
    pendingMove = move;
    if (!moveRafId) {
      moveRafId = requestAnimationFrame(() => {
        moveRafId = 0;
        flushPendingMove();
      });
    }
  });
  canvas.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "touch") return;
    // Prevent outer browser selection/drag heuristics from swallowing pointerup on canvas.
    e.preventDefault();
    touchController.cancelMomentum();
    blurMobileKeyboard();
    flushPendingMove();
    closeSelectPopup(true);
    closeContextMenu();
    audioPlayer.unlock();
    canvas.focus({ preventScroll: true });
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events without active pointer
    }
    const rect = canvas.getBoundingClientRect();
    const { x, y } = viewToPage(e.clientX - rect.left, e.clientY - rect.top);
    lastPointerX = x;
    lastPointerY = y;
    isPointerDragging = true;
    const now = e.timeStamp;
    if (
      e.button === lastDownButton &&
      now - lastDownTimeMs <= 500 &&
      Math.abs(x - lastDownX) <= 6 &&
      Math.abs(y - lastDownY) <= 6
    ) {
      localClickCount = (localClickCount % 3) + 1;
    } else {
      localClickCount = 1;
    }
    lastDownTimeMs = now;
    lastDownX = x;
    lastDownY = y;
    lastDownButton = e.button;
    // Pack client-computed clickCount (1..3) into bits 4..5 of button byte.
    const wireBtn = (e.button & 0x0f) | ((localClickCount & 0x03) << 4);
    backend.pointer(1, wireBtn, x, y, modifiersFromEvent(e));
  });
  canvas.addEventListener("pointerup", (e) => {
    if (e.pointerType === "touch") return;
    flushPendingMove();
    isPointerDragging = false;
    try {
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    const rect = canvas.getBoundingClientRect();
    const { x, y } = viewToPage(e.clientX - rect.left, e.clientY - rect.top);
    lastPointerX = x;
    lastPointerY = y;
    applyLocalCursor(x, y);
    const wireBtn = (e.button & 0x0f) | ((Math.max(1, localClickCount) & 0x03) << 4);
    backend.pointer(2, wireBtn, x, y, modifiersFromEvent(e));
  });
  canvas.addEventListener("pointercancel", (e) => {
    if (e.pointerType === "touch") return;
    flushPendingMove();
    isPointerDragging = false;
    const rect = canvas.getBoundingClientRect();
    const { x, y } = viewToPage(e.clientX - rect.left, e.clientY - rect.top);
    backend.pointer(2, 0, x, y, 0);
  });
  canvas.addEventListener("dragstart", (e) => e.preventDefault());
  canvas.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (bareMode) return;
    closeSelectPopup(true);
    const rect = canvas.getBoundingClientRect();
    const rawX = e.clientX - rect.left;
    const rawY = e.clientY - rect.top;
    const vp = currentViewport();
    const { x, y } = viewToPage(rawX, rawY);
    if (x < 0 || y < 0 || x > vp.w || y > vp.h) {
      onContextMenu(
        {
          x,
          y,
          linkUrl: "",
          selectionText: "",
          isEditable: false,
          canGoBack: !btnBack.disabled,
          canGoForward: !btnFwd.disabled,
        },
        { x: rawX, y: rawY },
      );
      return;
    }
    requestContextMenuAt(x, y);
  });
  contextMenu.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("pointerdown", (e) => {
    if (contextMenu.classList.contains("open") && !contextMenu.contains(e.target as Node)) {
      closeContextMenu();
    }
  });
  window.addEventListener(
    "wheel",
    () => {
      closeContextMenu();
    },
    { passive: true },
  );
  window.addEventListener("blur", () => {
    closeContextMenu();
  });

  // Capture-phase keyboard navigation for #context-menu so keys never leak to the remote page.
  window.addEventListener(
    "keydown",
    (e) => {
      if (!contextMenu.classList.contains("open")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeContextMenu();
        canvas.focus({ preventScroll: true });
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        moveContextMenuHighlight(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        moveContextMenuHighlight(-1);
      } else if (e.key === "Home") {
        e.preventDefault();
        e.stopPropagation();
        selectEdgeContextMenuItem(false);
      } else if (e.key === "End") {
        e.preventDefault();
        e.stopPropagation();
        selectEdgeContextMenuItem(true);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        if (
          contextMenuActiveIndex >= 0 &&
          contextMenuActiveIndex < contextMenuButtons.length &&
          !contextMenuButtons[contextMenuActiveIndex].disabled
        ) {
          contextMenuButtons[contextMenuActiveIndex].click();
        }
      } else if (e.key === "Tab") {
        closeContextMenu();
      }
    },
    true,
  );

  // Optimistic 120fps local scroll + MacBook trackpad pinch-to-zoom (ctrlKey wheel)
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      closeContextMenu();
      touchController.cancelMomentum();
      const rect = getCanvasRect();
      const rawX = e.clientX - rect.left;
      const rawY = e.clientY - rect.top;
      if (e.ctrlKey) {
        const factor = Math.exp(-e.deltaY * 0.01);
        applyZoomFactor(factor, rawX, rawY);
        return;
      }
      handleScrollDelta(rawX, rawY, e.deltaX, e.deltaY);
    },
    { passive: false },
  );

  // Safari macOS trackpad gesture events fallback (skipped when multi-touch PointerEvents are active)
  type SafariGestureEvent = Event & { scale?: number; clientX?: number; clientY?: number };
  let lastSafariGestureScale = 1;
  canvas.addEventListener(
    "gesturestart",
    (ev) => {
      ev.preventDefault();
      lastSafariGestureScale = 1;
    },
    { passive: false },
  );
  canvas.addEventListener(
    "gesturechange",
    (ev) => {
      ev.preventDefault();
      if (touchController.isActive()) return;
      const ge = ev as SafariGestureEvent;
      if (typeof ge.scale !== "number" || ge.scale <= 0) return;
      const factor = ge.scale / lastSafariGestureScale;
      lastSafariGestureScale = ge.scale;
      const rect = canvas.getBoundingClientRect();
      const rawX = typeof ge.clientX === "number" ? ge.clientX - rect.left : rect.width * 0.5;
      const rawY = typeof ge.clientY === "number" ? ge.clientY - rect.top : rect.height * 0.5;
      applyZoomFactor(factor, rawX, rawY);
    },
    { passive: false },
  );
  canvas.addEventListener(
    "gestureend",
    (ev) => {
      ev.preventDefault();
      lastSafariGestureScale = 1;
    },
    { passive: false },
  );

  // Find-in-page bar controls
  const openFindBar = () => {
    if (bareMode) return;
    findBar.classList.add("open");
    findInput.focus();
    findInput.select();
    if (findInput.value) backend.findInPage(findInput.value, true, false);
  };
  const closeFindBar = () => {
    findBar.classList.remove("open");
    findCount.textContent = "";
    backend.findInPage("", true, false);
    canvas.focus();
  };
  findInput.addEventListener("input", () => {
    backend.findInPage(findInput.value, true, false);
  });
  findInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      backend.findInPage(findInput.value, !e.shiftKey, true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeFindBar();
    }
  });
  findNext.addEventListener("click", () => backend.findInPage(findInput.value, true, true));
  findPrev.addEventListener("click", () => backend.findInPage(findInput.value, false, true));
  findClose.addEventListener("click", () => closeFindBar());

  // Native clipboard paste event (works for Cmd+V, Ctrl+V, and Edit -> Paste menu)
  window.addEventListener("paste", (e) => {
    if (
      document.activeElement === urlInput ||
      document.activeElement === findInput ||
      a11yRoot.contains(document.activeElement)
    )
      return;
    const text = e.clipboardData?.getData("text/plain");
    if (text) {
      e.preventDefault();
      backend.clipboardPaste(text);
    }
  });

  // Global browser-chrome shortcuts (Cmd+L, Cmd+F, Esc, Alt+T new tab, Alt+W close tab, Alt+1..9 switch tab)
  window.addEventListener("keydown", (e) => {
    const accel = e.metaKey || e.ctrlKey;
    if (e.key === "Escape" && selectPopup.classList.contains("open")) {
      e.preventDefault();
      closeSelectPopup(true);
      canvas.focus();
      return;
    }
    if (accel && e.code === "KeyF") {
      e.preventDefault();
      openFindBar();
      return;
    }
    if (accel && e.code === "KeyL") {
      e.preventDefault();
      urlInput.focus();
      urlInput.select();
      return;
    }
    if (accel && !e.altKey) {
      if (e.code === "Equal" || e.code === "NumpadAdd" || e.key === "+" || e.key === "=") {
        e.preventDefault();
        stepZoom(1);
        return;
      }
      if (e.code === "Minus" || e.code === "NumpadSubtract" || e.key === "-") {
        e.preventDefault();
        stepZoom(-1);
        return;
      }
      if (e.code === "Digit0" || e.code === "Numpad0") {
        e.preventDefault();
        resetViewZoomState();
        return;
      }
    }
    if (e.altKey && !accel && !e.shiftKey) {
      if (e.code === "KeyT") {
        e.preventDefault();
        triggerNewTab();
        return;
      }
      if (e.code === "KeyW" && activeTabId !== 0) {
        e.preventDefault();
        pendingTabSelectId = null;
        backend.tabClose(activeTabId);
        return;
      }
      if (e.code === "KeyH" && !bareMode) {
        e.preventDefault();
        setHudVisible(!hudVisible);
        return;
      }
      if (e.code.startsWith("Digit")) {
        const idx = Number(e.code.slice(5)) - 1;
        if (idx >= 0 && idx < currentTabs.length) {
          e.preventDefault();
          selectTabOptimistic(currentTabs[idx].tabId);
        }
      }
    }
  });

  // Keyboard forwarding + remote editing shortcuts
  const REMOTE_EDIT_CODES = new Set(["KeyA", "KeyC", "KeyX", "KeyZ", "KeyY"]);
  canvas.addEventListener("keydown", (e) => {
    const accel = e.metaKey || e.ctrlKey;
    if (accel) {
      if (e.code === "KeyR" && !e.shiftKey) {
        e.preventDefault();
        setLoadingUi(true, true);
        backend.navAction(2);
        return;
      }
      if (e.code === "BracketLeft") {
        e.preventDefault();
        setLoadingUi(true, true);
        backend.navAction(0);
        return;
      }
      if (e.code === "BracketRight") {
        e.preventDefault();
        setLoadingUi(true, true);
        backend.navAction(1);
        return;
      }
      if (e.code === "KeyV") {
        // Let the browser fire the native `paste` event when possible; fallback to Clipboard API.
        if (navigator.clipboard?.readText) {
          e.preventDefault();
          navigator.clipboard
            .readText()
            .then((text) => {
              if (text) backend.clipboardPaste(text);
            })
            .catch(() => {});
        }
        return;
      }
      if (REMOTE_EDIT_CODES.has(e.code)) {
        e.preventDefault();
        backend.key(0, modifiersFromEvent(e), e.code, e.key, "");
        return;
      }
      return;
    }
    if (e.altKey && e.code === "ArrowLeft") {
      e.preventDefault();
      backend.navAction(0);
      return;
    }
    if (e.altKey && e.code === "ArrowRight") {
      e.preventDefault();
      backend.navAction(1);
      return;
    }
    e.preventDefault();
    const text = e.key.length === 1 ? e.key : "";
    backend.key(0, modifiersFromEvent(e), e.code, e.key, text);
  });
  canvas.addEventListener("keyup", (e) => {
    const accel = e.metaKey || e.ctrlKey;
    if (accel && !REMOTE_EDIT_CODES.has(e.code)) return;
    e.preventDefault();
    backend.key(1, modifiersFromEvent(e), e.code, e.key, "");
  });

  // Perf HUD
  window.setInterval(() => {
    if (!hudVisible) return;
    const latest = backend.latestStats();
    if (!latest) return;
    const { render: s, net, localScrollY, serverScrollY } = latest;
    const kbps = (s.wireBytesPerSec / 1024).toFixed(1);
    const totalKb = (s.wireBytesTotal / 1024).toFixed(1);
    const rxQKb = (net.rxQueuedBytes / 1024).toFixed(1);
    const zoomState = viewZoom.getState();
    const lines = [
      `<span class="k">renderer</span> <span class="v">${s.mode} (${s.backend})</span>`,
      `<span class="k">mainGap </span> <span class="v">p95 ${percentile(mainRafDeltas, 95).toFixed(1)}ms / max ${mainMaxGapMs.toFixed(1)}ms</span> <span class="k">(jank:${mainJankFrames})</span>`,
      `<span class="k">peaks   </span> <span class="v">dl ${s.peakCompileMs.toFixed(1)}ms / img ${s.peakImageDecodeMs.toFixed(1)}ms / comp ${s.lastCompositeMs.toFixed(1)}ms</span>`,
      `<span class="k">cache   </span> <span class="v">${s.fontsCached}f / ${s.imagesCached}i / ${s.picturesCached}dl</span>`,
      `<span class="k">wire    </span> <span class="v">${kbps} KB/s</span> <span class="k">(${totalKb} KB tot)</span>`,
      `<span class="k">pipe    </span> <span class="v">${net.profile.rttMs}ms / ${net.profile.downlinkKbps ? `${net.profile.downlinkKbps}k` : "∞"}</span> <span class="k">q:${rxQKb}KB</span>`,
      `<span class="k">scroll  </span> <span class="v">local ${localScrollY}px</span> <span class="k">/ srv ${serverScrollY}px</span>`,
    ];
    if (Math.abs(zoomState.scale - 1) > 0.005) {
      lines.push(
        `<span class="k">zoom    </span> <span class="v">${Math.round(zoomState.scale * 100)}%</span> <span class="k">(${Math.round(zoomState.panX)}, ${Math.round(zoomState.panY)})</span>`,
      );
    }
    hud.innerHTML = lines.join("<br/>");
  }, 150);
}

boot().catch((err) => {
  const hud = document.getElementById("hud");
  if (hud) hud.textContent = `Fatal: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});
