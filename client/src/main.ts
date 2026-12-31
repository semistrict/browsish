import { A11yOverlay } from "./a11y/overlay";
import { Downlink } from "./transport/downlink";
import { AudioStream } from "./audio/stream";
import { BvsAudioPlayer } from "./audio/player";
import { BackgroundPause } from "./background_pause";
import { MobileNavigation } from "./mobile_navigation";
import { PauseGate } from "./pause_gate";
import {
  createChromeAutoHideController,
  resolveAutoHideEnabled,
  type ChromeAutoHideState,
} from "./chrome_autohide";
import { ChromeUiController, type SharedTabGroupSummary } from "./chrome_ui";
import {
  CURSOR_CSS,
  CURSOR_REGION_FIXED,
  CURSOR_REGION_PASS_THROUGH,
  type CursorRegion,
  type Rect,
  type SelectOptionItem,
  type TabInfo,
} from "./bvs/types";
import { preserveKeyboardFocus, tapsEditor } from "./renderer/editable_tap";
import { TouchController, ViewZoomController, type ViewZoomState } from "./renderer/touch";
import { shouldUseOffscreenWorker } from "./renderer/tile_cache";
import {
  computeMultiplayerSceneFit,
  computeSceneFit,
  scenePointToView,
  viewPointToScene,
  type SceneFit,
} from "./renderer/viewport";
import { ClickCounter, keyText, modifiersFromEvent, REMOTE_EDIT_CODES, wireButton } from "./input";
import {
  argbToCssHex,
  computeTabShareInfo,
  emptyDocHeightState,
  MultiplayerController,
  peersOnTab,
  reconcileDocumentContentHeight,
  type MultiplayerSnapshot,
  type SharedTabLinkSummary,
} from "./multiplayer";
import { CollabController, type CollabViewportTransform } from "./collab";
import { DevToolsController } from "./devtools";
import { createRemoteView, type RemoteView, type RemoteViewEvent } from "./remote_view";
import { diagnostics } from "./report/diagnostics_log";
import type { RecorderStats } from "./recorder/cost_meter";
import { RECORDER_MAX_BYTES } from "./recorder/flight_recorder";
import { onThreeFingerTap } from "./report/gesture";
import type { MarkRect } from "./report/mark";
import { MismatchWatch } from "./report/mismatch_watch";
import { ReportDialog } from "./report/report_dialog";
import { NET_PROFILES } from "./transport/netsim";
import {
  createSidebarHoverController,
  createTabIconElement,
  createTabListAnimator,
  formatTabTooltip,
  orderSidebarEntries,
  pickNextActiveTabAfterClose,
  resolveInitialSidebarCollapsed,
  SIDEBAR_STORAGE_KEY,
} from "./tab_sidebar";
import { WS_CLOSE_SELF_NESTED, WS_CLOSE_TAB_CLOSED } from "./transport/ws";
import {
  formatSessionConflictCopy,
  getOrCreateViewerId,
  parseSessionConflictReason,
  withViewerSessionParams,
  type SessionJoinMode,
} from "./session_conflict";
import type { TransportKind, WtInfo } from "./transport/wt";

function pageBasePath(): string {
  return location.pathname.endsWith(".html")
    ? location.pathname.slice(0, location.pathname.lastIndexOf("/") + 1)
    : location.pathname.endsWith("/")
      ? location.pathname
      : `${location.pathname}/`;
}

function wsEndpoint(): string {
  const basePath = pageBasePath();
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${basePath}ws`;
}

function formatDownloadSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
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

diagnostics.install();

async function boot() {
  const appEl = document.getElementById("app") as HTMLElement;
  const canvas = document.getElementById("surface") as HTMLCanvasElement;
  const mobileKbd = document.getElementById("mobile-kbd") as HTMLInputElement | null;
  const a11yRoot = document.getElementById("a11y-root") as HTMLElement;
  const wrap = document.getElementById("viewport-wrap") as HTMLElement;
  const tabBar = document.getElementById("tab-bar") as HTMLElement;
  const tabBarSlot = (document.getElementById("tab-bar-slot") as HTMLElement | null) ?? tabBar;
  const tabListEl = document.getElementById("tab-list") as HTMLElement;
  const btnNewTab = document.getElementById("btn-new-tab") as HTMLButtonElement;
  const btnSidebarToggle = document.getElementById("btn-sidebar-toggle") as HTMLButtonElement | null;
  const chrome = document.getElementById("chrome") as HTMLElement;
  const chromeSlot = (document.getElementById("chrome-slot") as HTMLElement | null) ?? chrome;
  const chromeRevealStrip = document.getElementById("chrome-reveal-strip") as HTMLButtonElement | null;
  const mobileBarSlot = document.getElementById("mobile-bar-slot") as HTMLElement | null;
  const mobileBar = document.getElementById("mobile-bar") as HTMLElement | null;
  const mobileRevealStrip = document.getElementById("mobile-reveal-strip") as HTMLButtonElement | null;
  const chromeMenuEl = document.getElementById("browsish-chrome-menu") as HTMLElement | null;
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
  const rawInitialRoute = params.get("url");
  const initialRoute =
    rawInitialRoute && location.hash && !rawInitialRoute.includes("#")
      ? rawInitialRoute + location.hash
      : rawInitialRoute;
  let initialRouteConsumed = !initialRoute;
  const bareMode = params.get("bare") === "1";
  const forceWs = params.get("transport") === "ws";
  const dprOverride = Number(params.get("dpr"));
  const forceMainThread = params.get("worker") === "0";
  const forceWorker = params.get("worker") === "1";
  /** The WebGL renderer's name, "no WebGL", or null when probing failed. */
  const probeWebGlRenderer = (): string | null => {
    try {
      const probe = document.createElement("canvas");
      const gl = (probe.getContext("webgl2") ?? probe.getContext("webgl")) as
        | WebGLRenderingContext
        | null;
      if (!gl) return "no WebGL";
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = String(
        (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) ?? "",
      );
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      return renderer;
    } catch {
      return null;
    }
  };
  const webGlRenderer = probeWebGlRenderer();
  const detectSoftwareWebGL = (): boolean =>
    webGlRenderer === "no WebGL" ||
    (webGlRenderer !== null &&
      /swiftshader|llvmpipe|softpipe|mesa offscreen|basic render driver/i.test(webGlRenderer));
  // When running inside a software-GL environment (such as a headless Browsish container
  // using SwiftShader), prefer MainThread + CanvasKit Software 2D canvas so the outer
  // Browsish capturer can read pixels from a software TextureLayerImpl instead of an
  // uncaptured OffscreenCanvas SurfaceLayer or GPU-only WebGL SharedImage.
  const forceSoftware = params.get("sw") === "1" || (!forceWorker && detectSoftwareWebGL());
  const useWorker = shouldUseOffscreenWorker({
    hasOffscreenCanvas: typeof canvas.transferControlToOffscreen === "function",
    forceMainThread,
    forceWorker,
    forceSoftware,
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
    platform: typeof navigator !== "undefined" ? navigator.platform : "",
    maxTouchPoints: typeof navigator !== "undefined" ? navigator.maxTouchPoints : 0,
  });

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
    tabBarSlot.style.display = "none";
    tabBar.style.display = "none";
    chromeSlot.style.display = "none";
    chrome.style.display = "none";
    if (chromeRevealStrip) chromeRevealStrip.style.display = "none";
    if (mobileBarSlot) mobileBarSlot.style.display = "none";
    if (mobileRevealStrip) mobileRevealStrip.style.display = "none";
    hud.style.display = "none";
    a11yRoot.style.display = "none";
  }

  let savedSidebarCollapsed: string | null = null;
  try {
    savedSidebarCollapsed = localStorage.getItem(SIDEBAR_STORAGE_KEY);
  } catch {
    // ignore storage restrictions
  }
  let sidebarCollapsed = !bareMode && resolveInitialSidebarCollapsed(params, savedSidebarCollapsed);
  let sidebarAnimating = false;
  let sidebarSettleTimer: number | null = null;
  let canvasWidthResetTimer: number | null = null;
  let chromeAnimating = false;
  let chromeSettleTimer: number | null = null;
  let canvasHeightResetTimer: number | null = null;
  let onLayoutSettled = () => {};
  let applyPreFetchResize = (_w: number, _h: number, _dpr: number) => {};
  let syncSidebarChromePin = () => {};

  const sidebarHover = createSidebarHoverController({
    isCollapsed: () => sidebarCollapsed && !bareMode,
    onHoverExpandedChange: (expanded) => {
      tabBar.classList.toggle("hover-expanded", expanded);
      syncSidebarChromePin();
    },
  });

  const readCssPx = (prop: string, fallback: number): number => {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(prop);
    const n = Number.parseFloat(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };

  const updateSidebarToggleUi = () => {
    if (!btnSidebarToggle) return;
    btnSidebarToggle.setAttribute("aria-expanded", sidebarCollapsed ? "false" : "true");
    btnSidebarToggle.title = sidebarCollapsed
      ? "Expand sidebar (Alt+S)"
      : "Collapse sidebar (Alt+S)";
  };

  if (!bareMode) {
    tabBarSlot.style.transition = "none";
    tabBar.style.transition = "none";
    tabBarSlot.classList.toggle("collapsed", sidebarCollapsed);
    tabBar.classList.toggle("collapsed", sidebarCollapsed);
    tabBar.classList.remove("hover-expanded");
    updateSidebarToggleUi();
    void tabBarSlot.offsetWidth;
    tabBarSlot.style.transition = "";
    tabBar.style.transition = "";
  }

  const finishSidebarTransition = () => {
    if (sidebarSettleTimer !== null) {
      window.clearTimeout(sidebarSettleTimer);
      sidebarSettleTimer = null;
    }
    if (!sidebarAnimating) return;
    sidebarAnimating = false;
    if (!chromeAnimating) onLayoutSettled();
    // Keep width: auto for a couple frames while the OffscreenCanvas worker commits the
    // final resized buffer so CSS width and buffer width stay locked 1:1 with zero squish.
    if (canvasWidthResetTimer !== null) window.clearTimeout(canvasWidthResetTimer);
    canvasWidthResetTimer = window.setTimeout(() => {
      canvasWidthResetTimer = null;
      if (!sidebarAnimating) {
        canvas.style.width = "";
        refreshViewportMetrics();
      }
    }, 80);
  };

  const setSidebarCollapsed = (collapsed: boolean, persist = true) => {
    const next = !bareMode && collapsed;
    if (next === sidebarCollapsed) return;
    sidebarCollapsed = next;
    updateSidebarToggleUi();
    if (persist) {
      try {
        localStorage.setItem(SIDEBAR_STORAGE_KEY, sidebarCollapsed ? "1" : "0");
      } catch {
        // ignore storage restrictions
      }
    }
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const animate = !bareMode && !reducedMotion && tabBarSlot.offsetParent !== null;
    if (animate) {
      if (canvasWidthResetTimer !== null) {
        window.clearTimeout(canvasWidthResetTimer);
        canvasWidthResetTimer = null;
      }
      sidebarAnimating = true;
      const isNativeMetal = document.documentElement.classList.contains("browsish-native-metal");
      if (!isNativeMetal) {
        // width: auto locks the canvas's CSS aspect ratio atomically to its backing pixel
        // buffer across OffscreenCanvas resizes, preventing even a 1-frame stretch/squish.
        canvas.style.width = "auto";
        const curSidebarW = tabBarSlot.getBoundingClientRect().width;
        const targetSidebarW = sidebarCollapsed
          ? readCssPx("--sidebar-collapsed-width", 53)
          : readCssPx("--sidebar-width", 224);
        const vp = refreshViewportMetrics();
        const targetViewportW = Math.max(1, Math.round(vp.w + (curSidebarW - targetSidebarW)));
        if (targetViewportW > vp.w) {
          // Collapsing (viewport growing): pre-resize the canvas and remote Chromium to
          // the final wider width immediately at t=0 so the reflowed page is revealed
          // smoothly as the sidebar slides shut, with zero dark void and zero end-pop.
          applyPreFetchResize(targetViewportW, vp.h, vp.dpr);
        }
      }
      if (sidebarSettleTimer !== null) window.clearTimeout(sidebarSettleTimer);
      sidebarSettleTimer = window.setTimeout(finishSidebarTransition, 280);
    }
    tabBarSlot.classList.toggle("collapsed", sidebarCollapsed);
    tabBar.classList.toggle("collapsed", sidebarCollapsed);
    sidebarHover.onCollapsedStateChanged(sidebarCollapsed);
    syncSidebarChromePin();
    if (!animate) {
      if (canvasWidthResetTimer !== null) {
        window.clearTimeout(canvasWidthResetTimer);
        canvasWidthResetTimer = null;
      }
      canvas.style.width = "";
      sidebarAnimating = false;
      if (!chromeAnimating) onLayoutSettled();
    }
  };

  tabBarSlot.addEventListener("transitionend", (e) => {
    if (e.target === tabBarSlot && e.propertyName === "width") {
      finishSidebarTransition();
    }
  });

  // Safari iOS-style automatic chrome collapse on scroll down, reveal on scroll up / hover / tap.
  const autoHideEnabled = resolveAutoHideEnabled(params, bareMode);
  const measureActiveChromeBar = (): {
    slot: HTMLElement | null;
    expandedH: number;
    collapsedH: number;
  } => {
    if (chromeSlot.offsetParent !== null) {
      const expandedH = Math.max(1, chrome.getBoundingClientRect().height || 44);
      const safeTop = Math.max(0, Number.parseFloat(getComputedStyle(chrome).paddingTop) || 0);
      return { slot: chromeSlot, expandedH, collapsedH: safeTop };
    }
    if (mobileBarSlot && mobileBar && mobileBarSlot.offsetParent !== null) {
      const expandedH = Math.max(1, mobileBar.getBoundingClientRect().height || 52);
      const padBottom = Math.max(0, Number.parseFloat(getComputedStyle(mobileBar).paddingBottom) || 0);
      const basePad = window.matchMedia?.("(pointer: coarse) and (orientation: landscape) and (max-height: 520px)").matches
        ? 4
        : 6;
      const safeBottom = Math.max(0, padBottom - basePad);
      return { slot: mobileBarSlot, expandedH, collapsedH: safeBottom };
    }
    return { slot: null, expandedH: 44, collapsedH: 0 };
  };

  const finishChromeTransition = () => {
    if (chromeSettleTimer !== null) {
      window.clearTimeout(chromeSettleTimer);
      chromeSettleTimer = null;
    }
    if (!chromeAnimating) return;
    chromeAnimating = false;
    if (!sidebarAnimating) onLayoutSettled();
    if (canvasHeightResetTimer !== null) window.clearTimeout(canvasHeightResetTimer);
    canvasHeightResetTimer = window.setTimeout(() => {
      canvasHeightResetTimer = null;
      if (!chromeAnimating) {
        canvas.style.height = "";
        refreshViewportMetrics();
      }
    }, 80);
  };

  const applyChromeAutoHideState = (state: ChromeAutoHideState, prev: ChromeAutoHideState) => {
    const collapsedChanged = state.collapsed !== prev.collapsed;
    if (collapsedChanged) {
      const reducedMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const activeBar = measureActiveChromeBar();
      const animate = !bareMode && !reducedMotion && activeBar.slot !== null;
      if (animate && activeBar.slot) {
        if (canvasHeightResetTimer !== null) {
          window.clearTimeout(canvasHeightResetTimer);
          canvasHeightResetTimer = null;
        }
        chromeAnimating = true;
        const isNativeMetal = document.documentElement.classList.contains("browsish-native-metal");
        if (!isNativeMetal) {
          canvas.style.height = "auto";
          const curSlotH = activeBar.slot.getBoundingClientRect().height;
          const targetSlotH = state.collapsed ? activeBar.collapsedH : activeBar.expandedH;
          const vp = refreshViewportMetrics();
          const targetViewportH = Math.max(1, Math.round(vp.h + (curSlotH - targetSlotH)));
          if (targetViewportH > vp.h) {
            // Collapsing (viewport growing): pre-resize once at t=0 so the extra height
            // renders cleanly as the bar slides away, with zero squish and zero thrashing.
            applyPreFetchResize(vp.w, targetViewportH, vp.dpr);
          }
        }
        if (chromeSettleTimer !== null) window.clearTimeout(chromeSettleTimer);
        chromeSettleTimer = window.setTimeout(finishChromeTransition, 280);
      } else {
        if (canvasHeightResetTimer !== null) {
          window.clearTimeout(canvasHeightResetTimer);
          canvasHeightResetTimer = null;
        }
        canvas.style.height = "";
        chromeAnimating = false;
      }
    }

    appEl.classList.toggle("chrome-collapsed", state.collapsed);
    appEl.classList.toggle("chrome-hover-revealed", state.hoverRevealed);
    chromeSlot.classList.toggle("collapsed", state.collapsed);
    chrome.classList.toggle("collapsed", state.collapsed);
    chrome.classList.toggle("hover-revealed", state.hoverRevealed);
    mobileBarSlot?.classList.toggle("collapsed", state.collapsed);
    mobileBar?.classList.toggle("collapsed", state.collapsed);
    window.__BROWSISH_NATIVE__?.setChromeVisible?.(state.visible);

    if (collapsedChanged && !chromeAnimating && !sidebarAnimating) {
      onLayoutSettled();
    }
  };

  const chromeAutoHide = createChromeAutoHideController({
    enabled: autoHideEnabled,
    getChromeHeight: () => {
      const bar = measureActiveChromeBar();
      return Math.max(0, bar.expandedH - bar.collapsedH);
    },
    onStateChange: applyChromeAutoHideState,
  });

  syncSidebarChromePin = () => {
    chromeAutoHide.setPin("sidebar", !bareMode && (!sidebarCollapsed || sidebarHover.isHoverExpanded()));
  };
  syncSidebarChromePin();
  chromeAutoHide.setPin("disconnected", true);
  chromeAutoHide.setPin("loading", true);

  chromeSlot.addEventListener("transitionend", (e) => {
    if (e.target === chromeSlot && e.propertyName === "height") {
      finishChromeTransition();
    }
  });
  mobileBarSlot?.addEventListener("transitionend", (e) => {
    if (e.target === mobileBarSlot && e.propertyName === "height") {
      finishChromeTransition();
    }
  });

  if (!bareMode) {
    const isChromeFocusTarget = (el: Element | null): boolean => {
      if (!el) return false;
      if (chrome.contains(el)) return true;
      if (mobileBar?.contains(el)) return true;
      if (chromeMenuEl?.contains(el)) return true;
      if (findBar.contains(el)) return true;
      const mpPopover = document.getElementById("mp-popover");
      if (mpPopover?.contains(el)) return true;
      return false;
    };
    const syncFocusPin = () => {
      chromeAutoHide.setPin("focus", isChromeFocusTarget(document.activeElement));
    };
    document.addEventListener("focusin", syncFocusPin, true);
    document.addEventListener("focusout", () => {
      // Defer one microtask so focus moving between two chrome buttons never flickers unlocked.
      queueMicrotask(syncFocusPin);
    }, true);

    const hasOpenChromeOverlay = (): boolean => {
      if (chromeMenuEl?.classList.contains("open")) return true;
      if (document.getElementById("browsish-drawer-backdrop")?.classList.contains("open")) return true;
      if (document.getElementById("tab-sheet-backdrop")?.classList.contains("open")) return true;
      if (document.getElementById("ext-side-panel")?.classList.contains("open")) return true;
      if (document.getElementById("prompt-bar")?.classList.contains("open")) return true;
      if (document.getElementById("js-dialog-backdrop")?.classList.contains("open")) return true;
      if (document.getElementById("notif-toast")?.classList.contains("open")) return true;
      if (findBar.classList.contains("open")) return true;
      if (document.getElementById("wake-overlay")?.classList.contains("open")) return true;
      if (mobileBar?.classList.contains("editing")) return true;
      const mpPopover = document.getElementById("mp-popover");
      if (mpPopover && !mpPopover.hidden) return true;
      const chatDrawer = document.getElementById("tab-chat-drawer");
      if (chatDrawer && !chatDrawer.hidden) return true;
      if (document.getElementById("report-backdrop")?.classList.contains("open")) return true;
      if (document.querySelector(".ext-popup-bubble")) return true;
      return false;
    };
    const syncOverlayPin = () => {
      chromeAutoHide.setPin("overlay", hasOpenChromeOverlay());
    };
    const observedOverlayEls = new WeakSet<Element>();
    const overlayAttrObserver = new MutationObserver(() => syncOverlayPin());
    const watchOverlayEl = (el: Element | null) => {
      if (!el || observedOverlayEls.has(el)) return;
      observedOverlayEls.add(el);
      overlayAttrObserver.observe(el, {
        attributes: true,
        attributeFilter: ["class", "hidden"],
      });
    };
    for (const id of [
      "browsish-chrome-menu",
      "browsish-drawer-backdrop",
      "tab-sheet-backdrop",
      "ext-side-panel",
      "prompt-bar",
      "js-dialog-backdrop",
      "notif-toast",
      "find-bar",
      "wake-overlay",
      "mobile-bar",
    ]) {
      watchOverlayEl(document.getElementById(id));
    }
    const bodyChildObserver = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node instanceof Element) {
            if (node.id === "mp-popover" || node.id === "report-backdrop") {
              watchOverlayEl(node);
            }
          }
        }
      }
      syncOverlayPin();
    });
    bodyChildObserver.observe(document.body, { childList: true });
    const wrapChildObserver = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node instanceof Element && node.id === "tab-chat-drawer") {
            watchOverlayEl(node);
            syncOverlayPin();
          }
        }
      }
    });
    wrapChildObserver.observe(wrap, { childList: true });
    syncOverlayPin();

    chromeRevealStrip?.addEventListener("pointerenter", (e) => {
      chromeAutoHide.onTopEdgePointerEnter({ pointerType: e.pointerType, buttons: e.buttons });
    });
    chromeRevealStrip?.addEventListener("pointermove", (e) => {
      chromeAutoHide.onTopEdgePointerEnter({ pointerType: e.pointerType, buttons: e.buttons });
    });
    chromeRevealStrip?.addEventListener("pointerleave", (e) => {
      chromeAutoHide.onTopEdgePointerLeave({ pointerType: e.pointerType });
    });
    chromeRevealStrip?.addEventListener("click", (e) => {
      e.preventDefault();
      chromeAutoHide.reveal();
    });
    mobileRevealStrip?.addEventListener("click", (e) => {
      e.preventDefault();
      chromeAutoHide.reveal();
    });
    chrome.addEventListener("pointerenter", (e) => {
      chromeAutoHide.onChromePointerEnter({ pointerType: e.pointerType, buttons: e.buttons });
    });
    chrome.addEventListener("pointerleave", (e) => {
      chromeAutoHide.onChromePointerLeave({ pointerType: e.pointerType });
    });
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (!chromeAutoHide.getState().hoverRevealed) return;
        const target = e.target;
        if (target instanceof Node) {
          if (chrome.contains(target)) return;
          if (chromeRevealStrip?.contains(target)) return;
          if (chromeMenuEl?.contains(target)) return;
          const mpPopover = document.getElementById("mp-popover");
          if (mpPopover?.contains(target)) return;
        }
        chromeAutoHide.dismissHoverReveal();
      },
      true,
    );
    window.addEventListener("blur", () => {
      chromeAutoHide.dismissHoverReveal();
    });
  }
  if (!bareMode) {
    tabBar.addEventListener("pointerenter", (e) => {
      sidebarHover.onPointerEnter({ pointerType: e.pointerType, buttons: e.buttons });
    });
    tabBar.addEventListener("pointermove", (e) => {
      sidebarHover.onPointerMove({ pointerType: e.pointerType, buttons: e.buttons });
    });
    tabBar.addEventListener("pointerleave", (e) => {
      sidebarHover.onPointerLeave({ pointerType: e.pointerType });
    });
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (!sidebarHover.isHoverExpanded()) return;
        const target = e.target;
        if (target instanceof Node) {
          if (tabBar.contains(target)) return;
          if (btnSidebarToggle?.contains(target)) return;
        }
        sidebarHover.collapseNow();
      },
      true,
    );
    window.addEventListener("blur", () => {
      sidebarHover.collapseNow();
    });
  }
  btnSidebarToggle?.addEventListener("click", (e) => {
    e.preventDefault();
    setSidebarCollapsed(!sidebarCollapsed);
    canvas.focus({ preventScroll: true });
  });

  const HUD_STORAGE_KEY = "browsish.hud";
  const hudParam = params.get("hud");
  const hudToggleLabel = document.getElementById("hud-toggle-label");
  let hudVisible = false;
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
      if (saved === "1") {
        hudVisible = true;
      }
    }
  }
  const setHudVisible = (visible: boolean, persist = true) => {
    hudVisible = !bareMode && visible;
    hud.classList.toggle("hidden", !hudVisible);
    btnHud.classList.toggle("active", hudVisible);
    btnHud.setAttribute("aria-pressed", hudVisible ? "true" : "false");
    if (hudToggleLabel) hudToggleLabel.textContent = hudVisible ? "On" : "Off";
    if (persist) {
      try {
        localStorage.setItem(HUD_STORAGE_KEY, hudVisible ? "1" : "0");
      } catch {
        // ignore storage restrictions
      }
    }
  };
  setHudVisible(hudVisible, false);
  btnHud.addEventListener("click", (e) => {
    e.preventDefault();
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
  /** Raw target list last received from the server (creation order + extension surfaces). */
  let lastTabTargets: TabInfo[] = [];
  /** Page tabs in visual sidebar order (newest at top, matching Alt+1..9). */
  let currentTabs: TabInfo[] = [];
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
    touch = false,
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
        const editable = touch && tapsEditor(regs, i, px, py);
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

  let presentedTransform: { scale: number; originX: number; originY: number } | null = null;
  let presentedMpScrollY = 0;

  const onScrollSync = (
    sx: number,
    sy: number,
    nextMpScrollY?: number,
    viewScale?: number,
    viewOriginX?: number,
    viewOriginY?: number,
  ) => {
    localScrollX = sx;
    localScrollY = sy;
    if (
      typeof viewScale === "number" &&
      typeof viewOriginX === "number" &&
      typeof viewOriginY === "number" &&
      Number.isFinite(viewScale) &&
      Number.isFinite(viewOriginX) &&
      Number.isFinite(viewOriginY)
    ) {
      presentedTransform = {
        scale: viewScale,
        originX: viewOriginX,
        originY: viewOriginY,
      };
      if (typeof nextMpScrollY === "number" && Number.isFinite(nextMpScrollY)) {
        presentedMpScrollY = nextMpScrollY;
      }
    }
    collab?.reposition();
    if (mpActive && typeof nextMpScrollY === "number") {
      multiplayer?.reposition();
    }
    const activeScrollY = mpActive
      ? typeof nextMpScrollY === "number" && Number.isFinite(nextMpScrollY)
        ? nextMpScrollY
        : mpScrollY
      : sy;
    const activeMaxScrollY = mpActive
      ? computeMpScrollBounds().maxScrollY
      : sceneContentH > 0 && sceneViewportH > 0
        ? Math.max(0, sceneContentH - sceneViewportH)
        : null;
    chromeAutoHide.onScrollPosition(activeScrollY, activeMaxScrollY);
    if (!isCoarsePointer && lastPointerX >= 0 && lastPointerY >= 0 && !isPointerDragging) {
      applyLocalCursor(lastPointerX, lastPointerY);
    }
  };

  let chromeUi: ChromeUiController | null = null;
  let multiplayer: MultiplayerController | null = null;
  let collab: CollabController | null = null;
  let devtools: DevToolsController | null = null;
  let currentTitle = "";
  let resetMpDocScroll = () => {};

  const NOTICE_BUTTON_CSS =
    "height:34px;padding:0 14px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;";
  const PRIMARY_NOTICE_BUTTON_CSS = `${NOTICE_BUTTON_CSS}border:1px solid #38bdf8;background:#0284c7;color:#fff;`;
  const SECONDARY_NOTICE_BUTTON_CSS = `${NOTICE_BUTTON_CSS}border:1px solid #334155;background:#111827;color:#e2e8f0;text-decoration:none;`;
  const noticeButton = (label: string, onClick: () => void) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.style.cssText = PRIMARY_NOTICE_BUTTON_CSS;
    button.addEventListener("click", onClick);
    return button;
  };
  /** A card over the viewport saying why it shows nothing. */
  const showNotice = (notice: { id: string; title: string; body: string; actions: HTMLElement[] }) => {
    const overlay = document.createElement("div");
    overlay.id = notice.id;
    overlay.setAttribute("role", "alert");
    overlay.style.cssText =
      "position:absolute;inset:0;z-index:20;display:grid;place-items:center;padding:24px;background:rgba(7,11,20,0.94);color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,Inter,Segoe UI,sans-serif;";
    const card = document.createElement("div");
    card.style.cssText =
      "max-width:440px;width:100%;background:#0d1424;border:1px solid #334155;border-radius:14px;padding:24px;box-shadow:0 20px 56px rgba(0,0,0,0.55);";
    const h = document.createElement("h2");
    h.textContent = notice.title;
    h.style.cssText = "margin:0 0 10px;font-size:17px;font-weight:700;color:#f8fafc;";
    const p = document.createElement("p");
    p.textContent = notice.body;
    p.style.cssText = "margin:0 0 18px;font-size:13.5px;line-height:1.55;color:#94a3b8;";
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:10px;flex-wrap:wrap;";
    row.append(...notice.actions);
    card.append(h, p, row);
    overlay.appendChild(card);
    wrap.appendChild(overlay);
    return overlay;
  };

  // A viewer that cannot go on (opened inside itself, or a tab link whose tab closed) stops and
  // says why instead of reconnecting.
  let viewerBlocked = false;
  let viewerPaused = false;
  const syncConnectionChromePin = () => {
    chromeAutoHide.setPin("disconnected", !isConnected || viewerPaused || viewerBlocked);
  };
  const blockViewer = (notice: { status: string; title: string; body: string; goBack: boolean }) => {
    if (viewerBlocked) return;
    viewerBlocked = true;
    isConnected = false;
    syncConnectionChromePin();
    statusPill.textContent = notice.status;
    statusPill.classList.remove("connected");
    chromeUi?.setConnectionState(false, statusPill.textContent);
    chromeUi?.setPaused(true);
    devtools?.close();
    withheldNotice?.remove();
    dismissSessionChoice();

    const actions: HTMLElement[] = [];
    if (notice.goBack) actions.push(noticeButton("Go back", () => history.back()));
    if (location.pathname.startsWith("/i/")) {
      const dashLink = document.createElement("a");
      dashLink.href = "/";
      dashLink.textContent = "Your browsers";
      dashLink.style.cssText = SECONDARY_NOTICE_BUTTON_CSS;
      actions.push(dashLink);
    }
    showNotice({ id: "viewer-blocked-notice", title: notice.title, body: notice.body, actions });
  };

  // A tab link locked to a site (the Share buttons' default) does not see the tab while it shows a
  // page elsewhere: the server withholds the page and says so. A writer may step back to the site.
  let withheldNotice: HTMLElement | null = null;
  const onPageWithheld = (withheld: boolean) => {
    withheldNotice?.remove();
    withheldNotice = null;
    if (!withheld || viewerBlocked) return;
    const site = document.body.dataset.linkSite || "the site it was shared from";
    const readOnly = document.body.classList.contains("browsish-readonly");
    withheldNotice = showNotice({
      id: "page-withheld-notice",
      title: "This tab is on another site",
      body: `This link shows ${site} only. The tab is on a page elsewhere, and shows here again once it is back on ${site}.`,
      actions: readOnly ? [] : [noticeButton("Go back", () => backend?.navAction(0))],
    });
  };
  const onSelfNested = () =>
    blockViewer({
      status: "blocked · self-nested",
      title: "This browser cannot be opened inside itself",
      body: "Opening the same Browsish instance inside one of its own tabs would shrink the viewport in a feedback loop and mirror frames infinitely. Open a different browser instance instead.",
      goBack: true,
    });
  const onTabClosed = () =>
    blockViewer({
      status: "tab closed",
      title: "This tab has closed",
      body: "The link showed a single browser tab, and that tab is no longer open. Ask whoever shared it for a new link.",
      goBack: false,
    });
  const isTabLink = () => document.body.classList.contains("browsish-tablink");
  const isUrlLocked = () =>
    document.body.classList.contains("browsish-readonly") ||
    document.body.classList.contains("browsish-sitelocked") ||
    Boolean(document.body.dataset.linkSite);

  let sessionChoiceOverlay: HTMLElement | null = null;
  let sessionChoiceKeyHandler: ((e: KeyboardEvent) => void) | null = null;
  const dismissSessionChoice = () => {
    if (sessionChoiceKeyHandler) {
      document.removeEventListener("keydown", sessionChoiceKeyHandler, true);
      sessionChoiceKeyHandler = null;
    }
    sessionChoiceOverlay?.remove();
    sessionChoiceOverlay = null;
  };
  const showSessionChoice = (opts: {
    title: string;
    body: string;
    takeoverLabel: string;
    shareLabel: string;
    onTakeover: () => void;
    onShare: () => void;
  }) => {
    dismissSessionChoice();
    const overlay = document.createElement("div");
    overlay.id = "session-choice-notice";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", "session-choice-title");
    overlay.style.cssText =
      "position:absolute;inset:0;z-index:25;display:grid;place-items:center;padding:24px;background:rgba(7,11,20,0.92);backdrop-filter:blur(8px);color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,Inter,Segoe UI,sans-serif;";
    const card = document.createElement("div");
    card.style.cssText =
      "max-width:460px;width:100%;background:#0d1424;border:1px solid #334155;border-radius:14px;padding:24px;box-shadow:0 20px 56px rgba(0,0,0,0.6);";
    const h = document.createElement("h2");
    h.id = "session-choice-title";
    h.textContent = opts.title;
    h.style.cssText = "margin:0 0 10px;font-size:17px;font-weight:700;color:#f8fafc;";
    const p = document.createElement("p");
    p.textContent = opts.body;
    p.style.cssText = "margin:0 0 20px;font-size:13.5px;line-height:1.55;color:#94a3b8;";

    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:10px;flex-wrap:wrap;align-items:center;";

    const choose = (fn: () => void) => {
      dismissSessionChoice();
      fn();
    };

    const takeoverBtn = document.createElement("button");
    takeoverBtn.type = "button";
    takeoverBtn.style.cssText = `${PRIMARY_NOTICE_BUTTON_CSS}gap:8px;`;
    const takeoverText = document.createElement("span");
    takeoverText.textContent = opts.takeoverLabel;
    const defaultTag = document.createElement("span");
    defaultTag.textContent = "Default";
    defaultTag.style.cssText =
      "font-size:10.5px;font-weight:600;padding:1px 6px;border-radius:999px;background:rgba(255,255,255,0.18);color:#f0f9ff;";
    takeoverBtn.append(takeoverText, defaultTag);
    takeoverBtn.addEventListener("click", () => choose(opts.onTakeover));

    const shareBtn = document.createElement("button");
    shareBtn.type = "button";
    shareBtn.textContent = opts.shareLabel;
    shareBtn.style.cssText = SECONDARY_NOTICE_BUTTON_CSS;
    shareBtn.addEventListener("click", () => choose(opts.onShare));

    row.append(takeoverBtn, shareBtn);
    card.append(h, p, row);
    overlay.appendChild(card);
    wrap.appendChild(overlay);
    sessionChoiceOverlay = overlay;

    sessionChoiceKeyHandler = (e: KeyboardEvent) => {
      if (!sessionChoiceOverlay) return;
      if (e.key === "Enter" && document.activeElement !== shareBtn) {
        e.preventDefault();
        e.stopPropagation();
        choose(opts.onTakeover);
      }
    };
    document.addEventListener("keydown", sessionChoiceKeyHandler, true);
    takeoverBtn.focus();
  };

  const onStatus = (connected: boolean, transport: TransportKind = activeTransport) => {
    if (viewerBlocked) return;
    isConnected = connected;
    activeTransport = transport;
    syncConnectionChromePin();
    if (connected) {
      if (!initialRouteConsumed) {
        initialRouteConsumed = true;
        try {
          const clean = new URL(location.href);
          if (clean.searchParams.has("url")) {
            clean.searchParams.delete("url");
            clean.hash = "";
            history.replaceState(null, "", clean.pathname + clean.search);
          }
        } catch {}
      }
      dismissSessionChoice();
      statusPill.textContent =
        transport === "WebTransport" ? "connected · H3" : "connected · WS";
      statusPill.classList.add("connected");
      chromeUi?.setConnectionState(true, statusPill.textContent);
      multiplayer?.onConnected();
    } else {
      if (viewerPause.has("session_conflict") || viewerPause.has("taken_over")) return;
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
    chromeAutoHide.setPin("loading", loading);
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

  let remoteLoading = false;
  const mobileNavigation = new MobileNavigation(
    document.getElementById("navigation-cover")!,
    [canvas, a11yRoot, ...(mobileKbd ? [mobileKbd] : [])],
    () => {
      chromeUi?.showMobileAddress(currentUrl, currentTitle);
      setLoadingUi(remoteLoading);
    },
  );

  const onPageMeta = (meta: {
    url: string;
    title: string;
    cursor: number;
    canGoBack: boolean;
    canGoForward: boolean;
    isLoading: boolean;
  }) => {
    const urlChanged = currentUrl !== "" && meta.url !== currentUrl;
    const docUrlChanged =
      urlChanged && meta.url.split("#")[0] !== currentUrl.split("#")[0];
    if (urlChanged) {
      closeContextMenu();
    }
    if (docUrlChanged) {
      resetMpDocScroll();
      chromeAutoHide.resetForNavigation(0);
    }
    if (urlChanged && meta.isLoading) {
      cursorRegions = null;
      lastHitPassThrough = false;
    }
    remoteLoading = meta.isLoading;
    mobileNavigation.onMeta(currentUrl, meta.url, meta.isLoading);
    currentUrl = meta.url;
    currentTitle = meta.title;
    const address = mobileNavigation.address;
    setLoadingUi(!!address || meta.isLoading, !address && urlChanged && meta.isLoading);
    if (document.activeElement !== urlInput) {
      urlInput.value = meta.url;
    }
    document.title = meta.title;
    chromeUi?.showMobileAddress(address ?? meta.url, address ? "" : meta.title);
    chromeUi?.updateHistoryButtons(meta.canGoBack, meta.canGoForward);
    collab?.onTabOrUrlChanged();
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
    const native = (window as unknown as { __BROWSISH_NATIVE__?: { writeClipboard?: (t: string) => void } })
      .__BROWSISH_NATIVE__;
    if (native && typeof native.writeClipboard === "function") {
      native.writeClipboard(text);
      return;
    }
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
        // A tab link's page shows one tab: it neither opens nor closes tabs.
        ...(isTabLink() ? [] : [{
          label: "Open link in new tab",
          action: () => {
            pendingTabSelectId = null;
            cursorRegions = null;
            lastHitPassThrough = false;
            localScrollX = 0;
            localScrollY = 0;
            presentedTransform = null;
            presentedMpScrollY = 0;
            resetClickTracking();
            resetViewZoomState();
            chromeAutoHide.resetForNavigation(0);
            setLoadingUi(true, true);
            backend.tabCreate(href);
          },
        }]),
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
          const native = (window as unknown as { __BROWSISH_NATIVE__?: { requestPaste?: () => void } })
            .__BROWSISH_NATIVE__;
          if (native && typeof native.requestPaste === "function") {
            native.requestPaste();
            return;
          }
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

    if (devtools?.canOpen()) {
      const inspectX = data.x;
      const inspectY = data.y;
      groups.push([
        {
          label: "Inspect",
          shortcut: "Alt+I",
          action: () => {
            devtools?.inspectAt(inspectX, inspectY);
          },
        },
      ]);
    }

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

  const showDownloadToast = (
    text: string,
    action: HTMLElement | null,
    durationMs = 20000,
  ) => {
    downloadToast.innerHTML = "";
    const label = document.createElement("span");
    label.textContent = text;
    downloadToast.append(label);
    if (action) downloadToast.append(action);
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "download-toast-close";
    dismiss.setAttribute("aria-label", "Dismiss");
    dismiss.textContent = "×";
    dismiss.addEventListener("click", () => {
      downloadToast.classList.remove("open");
      if (downloadToastTimer !== null) {
        window.clearTimeout(downloadToastTimer);
        downloadToastTimer = null;
      }
    });
    downloadToast.append(dismiss);
    downloadToast.classList.add("open");
    if (downloadToastTimer !== null) window.clearTimeout(downloadToastTimer);
    downloadToastTimer = window.setTimeout(() => {
      downloadToast.classList.remove("open");
      downloadToastTimer = null;
    }, durationMs);
  };

  if (!bareMode) {
    window.addEventListener("browsish:native-download-saved", (ev) => {
      const detail = (ev as CustomEvent<{ filename?: string; path?: string }>).detail;
      const savedPath = detail?.path ?? "";
      const savedName = detail?.filename || lastDownload?.filename || "file";
      let btn: HTMLButtonElement | null = null;
      if (savedPath && window.__BROWSISH_NATIVE__?.revealDownload) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.className = "download-toast-action";
        btn.textContent =
          window.__BROWSISH_NATIVE__?.platform === "ios-metal" ? "Share" : "Show in Finder";
        btn.addEventListener("click", () => {
          window.__BROWSISH_NATIVE__?.revealDownload?.(savedPath);
        });
      }
      showDownloadToast(`Saved ${savedName} to Downloads`, btn, 15000);
    });
  }

  const onDownloadReady = (downloadId: string, filename: string, sizeBytes: bigint) => {
    const sizeNum = Number(sizeBytes);
    lastDownload = { downloadId, filename, sizeBytes: sizeNum };
    const url = `${pageBasePath()}api/downloads/${encodeURIComponent(downloadId)}`;
    if (!bareMode) {
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.textContent = "Save";
      showDownloadToast(`Downloaded ${filename} (${formatDownloadSize(sizeNum)})`, link, 20000);

      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      window.setTimeout(() => a.remove(), 1000);
    }
  };

  let backend: RemoteView;
  const initialVp = currentViewport();
  const MAX_MP_VIRTUAL_HEIGHT = 16384;
  let sceneViewportW = initialVp.w;
  let sceneViewportH = initialVp.h;
  let sceneContentH = initialVp.h;
  let docHeightState = emptyDocHeightState();
  let mpActive = false;
  let mpScrollY = 0;
  const viewZoom = new ViewZoomController(initialVp.w, initialVp.h);
  const currentSceneFit = (scrollYOverride = mpScrollY): SceneFit => {
    const vp = currentViewport();
    return mpActive
      ? computeMultiplayerSceneFit(vp.w, vp.h, sceneViewportW, sceneViewportH, scrollYOverride)
      : computeSceneFit(vp.w, vp.h, sceneViewportW, sceneViewportH);
  };
  const computeMpScrollBounds = () => {
    const vp = currentViewport();
    const fit = computeMultiplayerSceneFit(vp.w, vp.h, sceneViewportW, sceneViewportH, 0);
    const fitScale = fit.scale > 0 ? fit.scale : 1;
    const visibleSceneH = vp.h / fitScale;
    const docH = Math.min(MAX_MP_VIRTUAL_HEIGHT, Math.max(visibleSceneH, sceneContentH));
    const maxScrollY = Math.max(0, docH - visibleSceneH);
    return { fitScale, visibleSceneH, docH, maxScrollY };
  };
  const setLocalMpScroll = (nextY: number, forceSend = false) => {
    const { maxScrollY, visibleSceneH, docH } = computeMpScrollBounds();
    const clamped = mpActive && Number.isFinite(nextY) ? Math.max(0, Math.min(maxScrollY, nextY)) : 0;
    const changed = Math.abs(clamped - mpScrollY) > 0.01;
    mpScrollY = clamped;
    if (changed || forceSend) {
      backend?.setMultiplayerScroll(clamped);
    }
    multiplayer?.setScrollMetrics(mpActive, mpScrollY, maxScrollY, visibleSceneH, docH);
    if (changed) {
      if (mpActive) {
        chromeAutoHide.onScrollPosition(clamped, maxScrollY);
      }
      if (!presentedTransform) {
        // Fallback for NativeMetal / pre-first-frame when renderer does not emit frame camera sync.
        presentedMpScrollY = clamped;
        multiplayer?.reposition();
        collab?.reposition();
      }
      if (!isCoarsePointer && lastPointerX >= 0 && lastPointerY >= 0 && !isPointerDragging) {
        applyLocalCursor(lastPointerX, lastPointerY);
      }
    }
  };
  resetMpDocScroll = () => {
    docHeightState = emptyDocHeightState();
    sceneContentH = currentViewport().h;
    if (mpScrollY > 0) {
      setLocalMpScroll(0, true);
    } else if (mpActive) {
      const b = computeMpScrollBounds();
      multiplayer?.setScrollMetrics(mpActive, 0, b.maxScrollY, b.visibleSceneH, b.docH);
    }
  };
  const viewToPage = (x: number, y: number) =>
    viewPointToScene(viewZoom.getState(), currentSceneFit(mpScrollY), x, y);
  const pageToView = (x: number, y: number) =>
    scenePointToView(
      viewZoom.getState(),
      currentSceneFit(presentedTransform ? presentedMpScrollY : mpScrollY),
      x,
      y,
    );
  const getCollabViewportTransform = (): CollabViewportTransform => {
    const vp = currentViewport();
    if (presentedTransform) {
      return {
        scale: presentedTransform.scale,
        originX: presentedTransform.originX,
        originY: presentedTransform.originY,
        viewportW: vp.w,
        viewportH: vp.h,
      };
    }
    const fit = currentSceneFit(mpScrollY);
    const zoom = viewZoom.getState();
    const scale = fit.scale * zoom.scale;
    return {
      scale,
      originX: (fit.offsetX - localScrollX * fit.scale) * zoom.scale + zoom.panX,
      originY: (fit.offsetY - localScrollY * fit.scale) * zoom.scale + zoom.panY,
      viewportW: vp.w,
      viewportH: vp.h,
    };
  };
  const onSceneViewport = (w: number, h: number, contentH?: number, clearColor?: number) => {
    if (w > 0 && h > 0) {
      sceneViewportW = w;
      sceneViewportH = h;
      docHeightState = reconcileDocumentContentHeight(
        docHeightState,
        h,
        contentH ?? h,
        mpActive,
        MAX_MP_VIRTUAL_HEIGHT,
      );
      sceneContentH = docHeightState.docH;
    }
    if (
      typeof clearColor === "number" &&
      !document.documentElement.classList.contains("browsish-native-metal")
    ) {
      const r = (clearColor >>> 16) & 0xff;
      const g = (clearColor >>> 8) & 0xff;
      const b = clearColor & 0xff;
      wrap.style.backgroundColor = `rgb(${r}, ${g}, ${b})`;
    }
    if (mpActive) {
      setLocalMpScroll(mpScrollY);
    }
    multiplayer?.reposition();
    collab?.reposition();
  };
  const syncViewZoom = (state: ViewZoomState, originX = 0, originY = 0) => {
    backend?.setViewZoom(state.scale, originX, originY, state.panX, state.panY);
    if (!presentedTransform) {
      multiplayer?.reposition();
      collab?.reposition();
    }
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
  const downlink = new Downlink(`${pageBasePath()}link-probe`, (kbps) => backend.setDownlink(kbps));
  const audioPlayer = new BvsAudioPlayer(
    () => downlink.roundTripMs,
    (clock) => backend?.setAudioSync(clock),
  );
  const a11yOverlay = new A11yOverlay(a11yRoot, (backendDomNodeId, action, value) => {
    backend.a11yAction(backendDomNodeId, action, value);
  });

  const tabElements = new Map<
    number,
    {
      item: HTMLDivElement;
      iconSlot: HTMLSpanElement;
      titleEl: HTMLSpanElement;
      sharedBadge: HTMLSpanElement;
      sharedText: HTMLSpanElement;
      faviconUrl: string;
      isLoading: boolean;
      baseTooltip: string;
    }
  >();
  const tabGroupHeaders = new Map<
    number,
    {
      header: HTMLDivElement;
      label: HTMLSpanElement;
    }
  >();
  const tabListAnimator = createTabListAnimator();

  let latestMultiplayerSnapshot: MultiplayerSnapshot | null = null;
  let sharedTabLinks = new Map<number, SharedTabLinkSummary>();
  let sharedTabGroups: SharedTabGroupSummary[] = [];
  let sharedTabLinksFetchInFlight = false;
  let sharedTabLinksRefetchQueued = false;
  let tabGroupMenuEl: HTMLDivElement | null = null;

  const closeTabGroupMenu = () => {
    tabGroupMenuEl?.remove();
    tabGroupMenuEl = null;
  };
  window.addEventListener("pointerdown", (ev) => {
    if (tabGroupMenuEl && !tabGroupMenuEl.contains(ev.target as Node)) {
      closeTabGroupMenu();
    }
  });

  const openTabGroupMenu = (tabId: number, clientX: number, clientY: number) => {
    if (isTabLink() || document.body.classList.contains("browsish-readonly")) return;
    closeTabGroupMenu();
    const memberGroup = sharedTabGroups.find((g) => g.tab_ids.includes(tabId)) ?? null;
    const defaultGroup = sharedTabGroups[0] ?? null;
    if (!memberGroup && !defaultGroup) return;

    const menu = document.createElement("div");
    menu.className = "tab-group-context-menu";
    menu.style.left = `${Math.min(clientX, window.innerWidth - 210)}px`;
    menu.style.top = `${Math.min(clientY, window.innerHeight - 110)}px`;

    const addBtn = (label: string, onClick: () => void) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = label;
      btn.addEventListener("click", () => {
        closeTabGroupMenu();
        onClick();
      });
      menu.append(btn);
    };

    if (memberGroup) {
      addBtn("New tab in shared group", () => {
        void chromeUi?.openTabInSharedGroup(memberGroup.id);
      });
      if (memberGroup.tab_ids.length > 1) {
        addBtn("Remove from shared group", () => {
          void chromeUi?.removeTabFromSharedGroup(memberGroup.id, tabId);
        });
      }
    } else if (defaultGroup) {
      addBtn("Add to shared group", () => {
        void chromeUi?.addTabToSharedGroup(defaultGroup.id, tabId);
      });
    }

    document.body.append(menu);
    tabGroupMenuEl = menu;
  };

  const syncMpActiveForTab = (tabId: number) => {
    const snap = latestMultiplayerSnapshot;
    const peersCount = snap ? peersOnTab(snap, tabId).length : 0;
    const isReadOnly = document.body.classList.contains("browsish-readonly");
    // Enable local independent scrolling whenever multiple viewers (including read-only
    // viewers!) are on the tab, or for read-only links so they can always scroll locally.
    const nextMpActive = peersCount > 1 || isReadOnly;
    if (nextMpActive !== mpActive) {
      mpActive = nextMpActive;
      if (!mpActive) {
        setLocalMpScroll(0, true);
      } else {
        setLocalMpScroll(mpScrollY, false);
      }
      chromeAutoHide.resetScrollAnchor(mpActive ? mpScrollY : localScrollY);
    }
    if (mpActive) {
      const b = computeMpScrollBounds();
      multiplayer?.setScrollMetrics(mpActive, mpScrollY, b.maxScrollY, b.visibleSceneH, b.docH);
    } else {
      multiplayer?.setScrollMetrics(false, 0, 0, 0, 0);
    }
  };

  const refreshTabShareIndicators = () => {
    const totalTabs = currentTabs.length;
    for (const [tabId, entry] of tabElements.entries()) {
      const memberGroup = sharedTabGroups.find((g) => g.tab_ids.includes(tabId)) ?? null;
      const baseInfo = computeTabShareInfo(
        tabId,
        activeTabId,
        totalTabs,
        latestMultiplayerSnapshot,
        sharedTabLinks,
      );
      const info =
        memberGroup && !baseInfo.shared
          ? {
              shared: true,
              live: memberGroup.viewers > 0,
              canControl: memberGroup.writers > 0,
              label:
                memberGroup.viewers > 0
                  ? `${memberGroup.viewers} ${memberGroup.viewers === 1 ? "viewer" : "viewers"}`
                  : "Shared",
              detail: memberGroup.allowed_sites?.length
                ? `Shared group (${memberGroup.allowed_sites.join(", ")})`
                : "Shared group",
            }
          : baseInfo;
      entry.item.classList.toggle("tab-shared", info.shared);
      entry.item.classList.toggle("tab-shared-live", info.live);
      entry.item.classList.toggle("tab-shared-control", info.shared && info.canControl);
      entry.item.dataset.shared = info.shared ? (info.live ? "live" : "link") : "false";
      if (info.shared) {
        if (entry.sharedText.textContent !== info.label) {
          entry.sharedText.textContent = info.label;
        }
        entry.sharedBadge.title = info.detail;
      } else {
        entry.sharedBadge.removeAttribute("title");
      }
      const nextTooltip = info.shared
        ? `${entry.baseTooltip}\n${info.detail}`
        : entry.baseTooltip;
      if (entry.item.title !== nextTooltip) {
        entry.item.title = nextTooltip;
      }
      if (info.shared) {
        entry.item.setAttribute(
          "aria-label",
          `${entry.titleEl.textContent || "Tab"} — ${info.detail}`,
        );
      } else {
        entry.item.removeAttribute("aria-label");
      }
    }
  };

  const fetchSharedTabLinks = async () => {
    const endpoint = document.body.dataset.sharedTabsPath;
    if (!endpoint || isTabLink()) return;
    if (sharedTabLinksFetchInFlight) {
      sharedTabLinksRefetchQueued = true;
      return;
    }
    sharedTabLinksFetchInFlight = true;
    try {
      const res = await fetch(endpoint, { cache: "no-store" });
      if (!res.ok) return;
      const body = (await res.json().catch(() => null)) as {
        tabs?: SharedTabLinkSummary[];
      } | null;
      const next = new Map<number, SharedTabLinkSummary>();
      if (Array.isArray(body?.tabs)) {
        for (const item of body.tabs) {
          if (typeof item?.tabId === "number" && item.tabId > 0) {
            next.set(item.tabId, {
              tabId: item.tabId,
              canView: Boolean(item.canView),
              canControl: Boolean(item.canControl),
              lockedSites: Array.isArray(item.lockedSites) ? item.lockedSites : [],
              unlocked: Boolean(item.unlocked),
              opened: Boolean(item.opened),
            });
          }
        }
      }
      sharedTabLinks = next;
      refreshTabShareIndicators();
    } catch {
      // Offline or standalone server without Worker share registry: live multiplayer state still applies.
    } finally {
      sharedTabLinksFetchInFlight = false;
      if (sharedTabLinksRefetchQueued) {
        sharedTabLinksRefetchQueued = false;
        void fetchSharedTabLinks();
      }
    }
  };

  window.addEventListener("browsish:shared-tabs-changed", () => {
    void fetchSharedTabLinks();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      void fetchSharedTabLinks();
    }
  });
  window.setInterval(() => {
    if (!document.hidden) {
      void fetchSharedTabLinks();
    }
  }, 30_000);
  void fetchSharedTabLinks();

  let resetClickTracking = () => {};

  const selectTabOptimistic = (tabId: number) => {
    closeContextMenu();
    if (tabId === activeTabId && pendingTabSelectId === null) {
      canvas.focus();
      return;
    }
    mobileNavigation.finish();
    pendingTabSelectId = tabId;
    pendingTabSelectAt = performance.now();
    activeTabId = tabId;
    document.body.dataset.tabId = String(tabId);
    cursorRegions = null;
    lastHitPassThrough = false;
    localScrollX = 0;
    localScrollY = 0;
    presentedTransform = null;
    presentedMpScrollY = 0;
    resetMpDocScroll();
    resetClickTracking();
    resetViewZoomState();
    syncMpActiveForTab(tabId);
    multiplayer?.onActiveTabChanged();
    refreshTabShareIndicators();
    chromeAutoHide.resetForNavigation(0);
    for (const [id, entry] of tabElements.entries()) {
      entry.item.classList.toggle("active", id === tabId);
      entry.item.setAttribute("aria-selected", id === tabId ? "true" : "false");
    }
    const chosen = currentTabs.find((t) => t.tabId === tabId);
    if (chosen) {
      currentUrl = chosen.url;
      chromeUi?.showMobileAddress(chosen.url, chosen.title);
      setLoadingUi(chosen.isLoading, chosen.isLoading);
      if (document.activeElement !== urlInput) {
        urlInput.value = chosen.url;
      }
      if (chosen.title) {
        document.title = chosen.title;
      }
      devtools?.setActiveTab(tabId, chosen.title || chosen.url);
    } else {
      devtools?.setActiveTab(tabId, "");
    }
    backend.tabSelect(tabId);
    canvas.focus();
  };

  const closeTab = (tabId: number) => {
    if (document.body.classList.contains("browsish-readonly")) return;
    if (isTabLink() && currentTabs.length <= 1) return;
    const nextNeighbor = pickNextActiveTabAfterClose(currentTabs, tabId, activeTabId);
    if (nextNeighbor !== null) {
      selectTabOptimistic(nextNeighbor);
    } else {
      pendingTabSelectId = null;
    }
    backend?.tabClose(tabId);
  };

  const setTabIconSlot = (slot: HTMLSpanElement, isLoading: boolean, faviconUrl: string) => {
    slot.replaceChildren(createTabIconElement(isLoading, faviconUrl));
  };

  const renderTabBar = (nextActiveId: number, targets: TabInfo[]) => {
    const prevActiveId = activeTabId;
    lastTabTargets = targets;
    const rawPageTabs = targets.filter((t) => t.kind === "tab");
    const showGroups = !isTabLink() && sharedTabGroups.length > 0;
    const { entries: sidebarEntries, orderedTabs: tabs } = orderSidebarEntries(
      rawPageTabs,
      sharedTabGroups,
      showGroups,
    );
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
    // The injected Share buttons link to the tab the page shows.
    document.body.dataset.tabId = String(displayActiveId);
    if (displayActiveId !== prevActiveId) {
      mobileNavigation.finish();
      resetClickTracking();
      closeContextMenu();
      viewZoom.reset();
      cancelTouchMomentum();
      syncMpActiveForTab(displayActiveId);
      multiplayer?.onActiveTabChanged();
      chromeAutoHide.resetForNavigation(0);
    }

    const aliveIds = new Set<number>();
    const newlyCreatedIds = new Set<number>();
    for (const tab of tabs) {
      aliveIds.add(tab.tabId);
      let entry = tabElements.get(tab.tabId);
      if (!entry) {
        newlyCreatedIds.add(tab.tabId);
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
        const triggerClose = () => closeTab(tab.tabId);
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

        item.addEventListener("contextmenu", (ev) => {
          if (isTabLink() || document.body.classList.contains("browsish-readonly")) return;
          if (sharedTabGroups.length === 0) return;
          ev.preventDefault();
          ev.stopPropagation();
          openTabGroupMenu(tab.tabId, ev.clientX, ev.clientY);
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

        const iconSlot = document.createElement("span");
        iconSlot.className = "tab-icon-slot";
        setTabIconSlot(iconSlot, tab.isLoading, tab.faviconUrl);

        const sharedBadge = document.createElement("span");
        sharedBadge.className = "tab-shared-badge";
        const sharedDot = document.createElement("span");
        sharedDot.className = "tab-shared-dot";
        sharedDot.setAttribute("aria-hidden", "true");
        const sharedText = document.createElement("span");
        sharedText.className = "tab-shared-text";
        sharedText.textContent = "Shared";
        sharedBadge.append(sharedDot, sharedText);

        entry = {
          item,
          iconSlot,
          titleEl,
          sharedBadge,
          sharedText,
          faviconUrl: tab.faviconUrl,
          isLoading: tab.isLoading,
          baseTooltip: formatTabTooltip(tab.title, tab.url),
        };

        item.append(iconSlot, titleEl, sharedBadge, closeBtn);
        tabElements.set(tab.tabId, entry);
      } else {
        const nextTitle = tab.title || tab.url || "New Tab";
        if (entry.titleEl.textContent !== nextTitle) {
          entry.titleEl.textContent = nextTitle;
        }
        if (entry.isLoading !== tab.isLoading || entry.faviconUrl !== tab.faviconUrl) {
          setTabIconSlot(entry.iconSlot, tab.isLoading, tab.faviconUrl);
          entry.faviconUrl = tab.faviconUrl;
          entry.isLoading = tab.isLoading;
        }
      }
      const isAct = tab.tabId === displayActiveId;
      entry.item.classList.toggle("active", isAct);
      entry.item.setAttribute("aria-selected", isAct ? "true" : "false");
      entry.item.classList.toggle("loading", tab.isLoading);
      entry.baseTooltip = formatTabTooltip(tab.title, tab.url);
    }

    for (const [id] of tabElements.entries()) {
      if (!aliveIds.has(id)) {
        tabElements.delete(id);
      }
    }

    document.body.classList.toggle("browsish-single-tab", tabs.length <= 1);

    const aliveGroupIds = new Set<number>();
    const desiredNodes: HTMLElement[] = [];
    for (const entry of sidebarEntries) {
      if (entry.kind === "group-header") {
        const group = entry.group;
        aliveGroupIds.add(group.id);
        let headerEntry = tabGroupHeaders.get(group.id);
        if (!headerEntry) {
          const header = document.createElement("div");
          const label = document.createElement("span");
          label.className = "tab-group-label";

          const addBtn = document.createElement("button");
          addBtn.type = "button";
          addBtn.className = "tab-group-add-btn";
          addBtn.textContent = "+";
          addBtn.title = "Open new tab in shared group";
          addBtn.setAttribute("aria-label", "Open new tab in shared group");
          addBtn.addEventListener("pointerdown", (ev) => {
            if (ev.button !== 0) return;
            ev.stopPropagation();
            ev.preventDefault();
            void chromeUi?.openTabInSharedGroup(group.id);
          });
          header.append(label, addBtn);
          headerEntry = { header, label };
          tabGroupHeaders.set(group.id, headerEntry);
        }
        headerEntry.header.className = `tab-group-header${group.viewers > 0 ? " live" : ""}`;
        const siteLabel =
          group.allowed_sites && group.allowed_sites.length > 0
            ? group.allowed_sites.length === 1
              ? group.allowed_sites[0]
              : `${group.allowed_sites.length} sites`
            : "Any site";
        const viewerLabel = group.viewers > 0 ? ` · ${group.viewers} live` : "";
        const nextLabel = `Shared · ${siteLabel}${viewerLabel}`;
        if (headerEntry.label.textContent !== nextLabel) {
          headerEntry.label.textContent = nextLabel;
        }
        const nextTitle =
          group.allowed_sites && group.allowed_sites.length > 0
            ? `Shared tab group (${group.allowed_sites.join(", ")})`
            : "Shared tab group (any site)";
        if (headerEntry.label.title !== nextTitle) {
          headerEntry.label.title = nextTitle;
        }
        desiredNodes.push(headerEntry.header);
      } else {
        desiredNodes.push(tabElements.get(entry.tab.tabId)!.item);
      }
    }

    for (const [gid] of tabGroupHeaders.entries()) {
      if (!aliveGroupIds.has(gid)) {
        tabGroupHeaders.delete(gid);
      }
    }

    const activeItem = tabElements.get(displayActiveId)?.item ?? null;
    const topEntry = sidebarEntries[0];
    const scrollToTop =
      topEntry?.kind === "tab" &&
      newlyCreatedIds.has(topEntry.tab.tabId) &&
      topEntry.tab.tabId === displayActiveId;
    tabListAnimator.reconcile(tabListEl, desiredNodes, {
      scrollToTop,
      activeNode: displayActiveId !== prevActiveId ? activeItem : null,
    });
    refreshTabShareIndicators();
    const activeTabObj = tabs.find((t) => t.tabId === displayActiveId);
    devtools?.setActiveTab(
      displayActiveId,
      activeTabObj ? activeTabObj.title || activeTabObj.url : "",
    );
    collab?.onTabOrUrlChanged();
    chromeUi?.onTabsUpdate(targets, displayActiveId);
  };

  if (!bareMode) {
    const stageEl = document.getElementById("stage-area");
    const paneEl = document.getElementById("devtools-pane");
    const bodyEl = document.getElementById("devtools-body");
    const splitterEl = document.getElementById("devtools-splitter");
    const titleEl = document.getElementById("devtools-title");
    const statusDotEl = document.getElementById("devtools-status-dot");
    const dockBtnEl = document.getElementById("devtools-btn-dock") as HTMLButtonElement | null;
    const popoutBtnEl = document.getElementById("devtools-btn-popout") as HTMLButtonElement | null;
    const reloadBtnEl = document.getElementById("devtools-btn-reload") as HTMLButtonElement | null;
    const closeBtnEl = document.getElementById("devtools-btn-close") as HTMLButtonElement | null;
    if (
      stageEl &&
      paneEl &&
      bodyEl &&
      splitterEl &&
      titleEl &&
      statusDotEl &&
      dockBtnEl &&
      popoutBtnEl &&
      reloadBtnEl &&
      closeBtnEl
    ) {
      devtools = new DevToolsController({
        stageEl,
        paneEl,
        bodyEl,
        splitterEl,
        titleEl,
        statusDotEl,
        dockBtnEl,
        popoutBtnEl,
        reloadBtnEl,
        closeBtnEl,
        canOpen: () => !document.body.classList.contains("browsish-readonly") && !isTabLink(),
        isNativeDesktop: () => Boolean(window.__BROWSISH_NATIVE__),
        onLayoutChanged: () => onLayoutSettled(),
        onOpenTab: (url) => {
          if (!isTabLink()) backend?.tabCreate(url);
        },
        onCopyText: (text) => onClipboardCopy(text),
        onFocusPage: () => canvas.focus({ preventScroll: true }),
      });
    }
  }

  chromeUi = new ChromeUiController(
    {
      getActiveTabId: () => activeTabId,
      getTabs: () => currentTabs,
      getCurrentUrl: () => currentUrl,
      getCurrentTitle: () => currentTitle,
      getPendingAddress: () => mobileNavigation.address,
      navigate: (url) => {
        if (isUrlLocked() || !backend) return;
        cancelTouchMomentum();
        resetMpDocScroll();
        chromeAutoHide.resetForNavigation(0);
        mobileNavigation.begin(url);
        chromeUi?.showMobileAddress(url, "");
        setLoadingUi(true, true);
        backend.navigate(url);
      },
      navAction: (action) => backend?.navAction(action),
      tabCreate: (url) => {
        if (document.body.classList.contains("browsish-readonly")) return;
        backend?.tabCreate(url ?? "");
      },
      tabSelect: (tabId) => selectTabOptimistic(tabId),
      tabClose: (tabId) => closeTab(tabId),
      onTabGroupsChange: (groups) => {
        sharedTabGroups = groups;
        renderTabBar(activeTabId, lastTabTargets);
      },
      focusUrlBar: () => {
        if (isUrlLocked()) return;
        chromeAutoHide.reveal();
        urlInput.focus();
        urlInput.select();
      },
      toggleHud: () => btnHud.click(),
      reportProblem: () => openReport(),
      getViewport: () => refreshViewportMetrics(),
      applyLocalResize: () => {
        const vp = refreshViewportMetrics();
        viewZoom.reset();
        viewZoom.setViewport(vp.w, vp.h);
        backend?.resize(vp.w, vp.h, vp.dpr);
        backend?.setViewZoom(1, vp.w * 0.5, vp.h * 0.5, 0, 0);
        return vp;
      },
      createSurfaceView: (surfaceCanvas, choice, onEvent) =>
        createRemoteView(
          surfaceCanvas,
          {
            useWorker,
            forceSoftware,
            // Reports record the page view only.
            record: null,
            wsUrl: `${wsEndpoint()}/surface?${"tab" in choice ? `tab=${choice.tab}` : `after=${choice.after}`}`,
            wtUrl: null,
            wtCertHashBase64: null,
            netProfile: netSelect.value,
            initialRoute: null,
            viewportW: 1,
            viewportH: 1,
            dpr: currentViewport().dpr,
            clientName: "browsish-surface",
          },
          onEvent,
        ),
      focusPage: () => canvas.focus({ preventScroll: true }),
      toggleDevTools: () => devtools?.toggle(),
      onDevToolsCapabilities: (available, rev) => devtools?.setCapabilities(available, rev),
      openFind: () => openFindBar(),
      togglePeople: () => multiplayer?.togglePopover(),
      toggleMarkup: () => collab?.toggleDock(),
      toggleChat: () => collab?.toggleChat(),
    },
    bareMode,
  );

  // The viewer (stream, events, extension surfaces) disconnects while hidden a while or once
  // the browser fell asleep, and connects again when neither holds.
  const viewerPause = new PauseGate((paused) => {
    viewerPaused = paused;
    syncConnectionChromePin();
    backend.setPaused(paused);
    chromeUi?.setPaused(paused);
  });
  const onAsleep = () => {
    // A tab link's tab does not survive its browser going to sleep.
    if (isTabLink()) {
      onTabClosed();
      return;
    }
    dismissSessionChoice();
    viewerPause.set("asleep", true);
    chromeUi?.showAsleep(() => viewerPause.set("asleep", false));
  };
  const onSessionConflict = (reason: string) => {
    if (viewerBlocked) return;
    isConnected = false;
    statusPill.textContent = "active on another device";
    statusPill.classList.remove("connected");
    chromeUi?.hideWakeOverlay();
    chromeUi?.setConnectionState(false, statusPill.textContent);
    viewerPause.set("session_conflict", true);
    const copy = formatSessionConflictCopy(parseSessionConflictReason(reason));
    showSessionChoice({
      title: copy.title,
      body: copy.body,
      takeoverLabel: "Take over session",
      shareLabel: "Join as sharing session",
      onTakeover: () => {
        statusPill.textContent = "taking over…";
        backend.setSessionMode("takeover");
        viewerPause.set("session_conflict", false);
      },
      onShare: () => {
        statusPill.textContent = "joining sharing session…";
        backend.setSessionMode("share");
        viewerPause.set("session_conflict", false);
      },
    });
  };
  const onSessionTakenOver = () => {
    if (viewerBlocked) return;
    isConnected = false;
    statusPill.textContent = "moved to another device";
    statusPill.classList.remove("connected");
    chromeUi?.hideWakeOverlay();
    chromeUi?.setConnectionState(false, statusPill.textContent);
    viewerPause.set("taken_over", true);
    showSessionChoice({
      title: "Session moved to another device",
      body:
        "Your browser session was taken over on another device. Take it back to disconnect the other device " +
        "and start a fresh session sized to this screen, or join as a sharing session alongside it.",
      takeoverLabel: "Take back session",
      shareLabel: "Join as sharing session",
      onTakeover: () => {
        statusPill.textContent = "taking over…";
        backend.setSessionMode("takeover");
        viewerPause.set("taken_over", false);
      },
      onShare: () => {
        statusPill.textContent = "joining sharing session…";
        backend.setSessionMode("share");
        viewerPause.set("taken_over", false);
      },
    });
  };

  const onRemoteEvent = (ev: RemoteViewEvent) => {
    switch (ev.type) {
      case "fatalClose":
      case "asleep":
      case "connectionFailed":
      case "sessionConflict":
      case "sessionTakenOver":
        mobileNavigation.finish();
        sound?.setConnected(false);
        break;
    }
    switch (ev.type) {
      case "status":
        sound?.setConnected(ev.connected && ev.transport !== "WebTransport");
        downlink.setConnected(ev.connected);
        if (!ev.connected) mobileNavigation.finish();
        onStatus(ev.connected, ev.transport);
        break;
      case "fatalClose":
        if (ev.code === WS_CLOSE_SELF_NESTED) onSelfNested();
        if (ev.code === WS_CLOSE_TAB_CLOSED) onTabClosed();
        break;
      case "asleep":
        onAsleep();
        break;
      case "connectionFailed":
        diagnostics.add("error", "Connection:", ev.message);
        chromeUi?.showConnectionFailed(ev.message, () => location.reload());
        break;
      case "sessionConflict":
        onSessionConflict(ev.reason);
        break;
      case "sessionTakenOver":
        onSessionTakenOver();
        break;
      case "pageMeta":
        onPageMeta(ev);
        break;
      case "pageWithheld":
        if (ev.withheld) mobileNavigation.finish();
        onPageWithheld(ev.withheld);
        break;
      case "clipboardCopy":
        onClipboardCopy(ev.text);
        break;
      case "tabList":
        renderTabBar(ev.activeTabId, ev.tabs);
        break;
      case "a11yTree":
        if (!bareMode) a11yOverlay.update(ev.treeSeq, ev.focusedNodeId, ev.nodes);
        break;
      case "audioChunk":
        audioPlayer.enqueue(
          ev.streamId,
          ev.codec,
          ev.sampleRate,
          ev.channels,
          ev.timestampUs,
          ev.data,
          ev.serverTimeUs ?? 0n,
        );
        break;
      case "findResult":
        onFindResult(ev.activeMatch, ev.totalMatches);
        break;
      case "selectPopup":
        onSelectPopup(ev.rect, ev.selectedIndex, ev.options);
        break;
      case "fileChooserOpened":
        onFileChooserOpened(ev.backendDomNodeId, ev.multiple);
        break;
      case "downloadReady":
        mobileNavigation.finish();
        onDownloadReady(ev.downloadId, ev.filename, ev.sizeBytes);
        break;
      case "cursorRegions":
        onCursorRegions(ev.scrollX, ev.scrollY, ev.regions);
        break;
      case "contextMenu":
        onContextMenu(ev);
        break;
      case "scrollSync":
        a11yOverlay.noteScrollActivity();
        onScrollSync(
          ev.localX,
          ev.localY,
          ev.mpScrollY,
          ev.viewScale,
          ev.viewOriginX,
          ev.viewOriginY,
        );
        break;
      case "sceneViewport":
        mobileNavigation.onScene();
        onSceneViewport(ev.viewportW, ev.viewportH, ev.contentH, ev.clearColor);
        break;
      case "multiplayerState": {
        const snapshot: MultiplayerSnapshot = {
          selfPeerId: ev.selfPeerId,
          maxSeats: ev.maxSeats,
          sharedViewportW: ev.sharedViewportW,
          sharedViewportH: ev.sharedViewportH,
          peers: ev.peers,
        };
        latestMultiplayerSnapshot = snapshot;
        syncMpActiveForTab(activeTabId);
        multiplayer?.update(snapshot);
        refreshTabShareIndicators();
        break;
      }
      case "collabState":
        collab?.onCollabState(ev.tabId, ev.payloadJson);
        break;
      case "error":
        hud.textContent = `Worker error: ${ev.message}`;
        diagnostics.add("error", "Render worker:", ev.message);
        break;
    }
  };
  /**
   * The page view's flight recorder: a phone (a coarse pointer on a small screen) keeps less.
   * `?record=0` turns it off, to measure what recording costs.
   */
  function recordLimits(): { maxBytes: number } | null {
    if (params.get("record") === "0") return null;
    const phone = isCoarsePointer && Math.min(screen.width, screen.height) < 600;
    return { maxBytes: phone ? RECORDER_MAX_BYTES.phone : RECORDER_MAX_BYTES.desktop };
  }
  const rawSessionParam = params.get("session");
  const initialSessionMode: SessionJoinMode =
    rawSessionParam === "takeover" || rawSessionParam === "share" ? rawSessionParam : "ask";
  const basePageWsUrl = bareMode
    ? wsEndpoint()
    : withViewerSessionParams(wsEndpoint(), getOrCreateViewerId(), initialSessionMode);
  // Older native hosts use inline audio to keep background playback alive.
  const splitSound = !window.__BROWSISH_NATIVE__ || window.__BROWSISH_NATIVE__.capabilities?.audioStream;
  const pageWsUrl = initialRoute
    ? (() => {
        const u = new URL(basePageWsUrl);
        u.searchParams.set("url", initialRoute);
        return u.toString();
      })()
    : basePageWsUrl;

  const socket = new URL(pageWsUrl);
  if (splitSound) socket.searchParams.set("audio_split", "1");
  const sound = splitSound ? new AudioStream(socket.href, audioPlayer, () => backend.noteAudio?.()) : null;
  backend = await createRemoteView(
    canvas,
    {
      useWorker,
      forceSoftware,
      preferNativeMetal: true,
      record: recordLimits(),
      wsUrl: socket.href,
      wtUrl,
      wtCertHashBase64,
      netProfile: netSelect.value,
      initialRoute,
      viewportW: initialVp.w,
      viewportH: initialVp.h,
      dpr: initialVp.dpr,
      clientName:
        typeof window !== "undefined" && window.__BROWSISH_NATIVE__
          ? window.__BROWSISH_NATIVE__.platform === "ios-metal"
            ? `browsish-ios-metal#${clientToken}`
            : `browsish-desktop-metal#${clientToken}`
          : `browsish-web-${useWorker ? "offscreen-worker" : "canvaskit"}#${clientToken}`,
    },
    onRemoteEvent,
  );

  const backgroundPause = new BackgroundPause({
    isHidden: () => document.visibilityState === "hidden",
    isAudible: () => audioPlayer.isAudible(),
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (handle) => window.clearTimeout(handle as number),
    setPaused: (paused) => {
      if (paused && !bareMode) {
        // Re-check for another active device if this tab comes back after idling in the background.
        backend.setSessionMode("ask");
      }
      viewerPause.set("hidden", paused);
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

  multiplayer = new MultiplayerController(
    wrap,
    chrome,
    {
      pageToView: (x, y) => pageToView(x, y),
      getLocalViewport: () => currentViewport(),
      getActiveTabId: () => activeTabId,
      getZoomScale: () => viewZoom.getState().scale,
      setZoom: (scale, ox, oy) => {
        setZoom(scale, ox, oy);
      },
      resetZoom: () => {
        resetViewZoomState();
      },
      sendPresence: (name, cursorVisible) => backend.presenceUpdate(name, cursorVisible),
      setLocalScrollY: (scrollY) => setLocalMpScroll(scrollY),
      isReadOnlyLink: () => document.body.classList.contains("browsish-readonly"),
      focusCanvas: () => canvas.focus({ preventScroll: true }),
    },
    bareMode,
  );
  if (isConnected) {
    multiplayer.onConnected();
  }

  let onCanvasWheel = (_e: WheelEvent) => {};

  collab = new CollabController(
    wrap,
    chrome,
    {
      getViewportTransform: getCollabViewportTransform,
      scrollToDocY: (docY) => {
        if (mpActive) {
          setLocalMpScroll(docY);
        } else {
          const deltaY = docY - localScrollY;
          if (Math.abs(deltaY) > 4) {
            const vp = currentViewport();
            const pt = viewToPage(vp.w * 0.5, vp.h * 0.5);
            backend.wheel(pt.x, pt.y, 0, deltaY);
          }
        }
      },
      getActiveTabId: () => activeTabId,
      getCurrentUrl: () => currentUrl,
      getCurrentTabTitle: () => currentTitle,
      getSelfPeerId: () => latestMultiplayerSnapshot?.selfPeerId ?? 0,
      getSelfColorHex: () => {
        const snap = latestMultiplayerSnapshot;
        const me = snap?.peers.find((p) => p.peerId === snap.selfPeerId);
        return me ? argbToCssHex(me.color) : "#38bdf8";
      },
      sendCollabAction: (payloadJson) => backend.sendCollabAction(payloadJson),
      onPeerAvatars: (avatars) => multiplayer?.setPeerAvatars(avatars),
      focusCanvas: () => canvas.focus({ preventScroll: true }),
      onWheelPassThrough: (ev) => onCanvasWheel(ev),
    },
    bareMode,
  );

  /** The viewer's state: connection, page, tabs, zoom, scroll and render stats. */
  const viewerState = () => {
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
      sidebarCollapsed,
      sidebarHoverExpanded: sidebarHover.isHoverExpanded(),
      chromeCollapsed: chromeAutoHide.getState().collapsed,
      chromeHoverRevealed: chromeAutoHide.getState().hoverRevealed,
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
      scrollX: localScrollX,
      scrollY: localScrollY,
      serverScrollX: latest?.serverScrollX ?? 0,
      serverScrollY: latest?.serverScrollY ?? 0,
      wireBytesTotal: s?.wireBytesTotal ?? 0,
      fontsCached: s?.fontsCached ?? 0,
      imagesCached: s?.imagesCached ?? 0,
      picturesCached: s?.picturesCached ?? 0,
      lastSceneLayers: s?.lastSceneLayers ?? 0,
      externalTexturesCached: s?.externalTexturesCached ?? 0,
      externalVideoFramesReceived: s?.externalVideoFramesReceived ?? 0,
      externalVideoFramesDecoded: s?.externalVideoFramesDecoded ?? 0,
      lastExternalVideoCodec: s?.lastExternalVideoCodec ?? -1,
      typing: s?.typing ?? null,
      audio: audioPlayer.getStats(),
      downlinkKbps: downlink.kbps,
      multiplayer: multiplayer?.getSnapshot() ?? null,
      mpActive,
      mpScrollY,
      sceneViewportW,
      sceneViewportH,
      sceneContentH,
      mismatchWatch: mismatchWatch.status(),
    };
  };

  /** Frame pacing and render cost, main thread and renderer. */
  const benchSnapshot = () => {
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
      tileCacheHits: s?.tileCacheHits ?? 0,
      tileCacheMisses: s?.tileCacheMisses ?? 0,
      tileCacheSize: s?.tileCacheSize ?? 0,
      externalVideoFramesReceived: s?.externalVideoFramesReceived ?? 0,
      externalVideoFramesDecoded: s?.externalVideoFramesDecoded ?? 0,
      recorder: latest?.recorder ?? null,
    };
  };

  /** The device and how this viewer runs on it. */
  const deviceInfo = () => ({
    userAgent: navigator.userAgent,
    language: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    screen: { w: screen.width, h: screen.height, dpr: window.devicePixelRatio },
    webGlRenderer,
    renderer: useWorker ? "worker" : forceSoftware ? "main thread, software" : "main thread",
    standalone: window.matchMedia("(display-mode: standalone)").matches,
    readOnly: document.body.classList.contains("browsish-readonly"),
    tabLink: isTabLink(),
  });

  let reportDialog: ReportDialog | null = null;
  const openReport = () => {
    reportDialog ??= new ReportDialog({
      // A server without the endpoint (a local browsish-server) answers 404: no frames.
      freezeChromium: async () => {
        const res = await fetch(new URL("api/reports/freeze", document.baseURI), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tabId: activeTabId || null }),
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { freeze?: unknown };
        return typeof body.freeze === "string" ? body.freeze : null;
      },
      exportRecording: () => backend.exportRecording(),
      capturePng: () => backend.capturePng(),
      context: () => ({ viewer: viewerState(), bench: benchSnapshot(), device: deviceInfo() }),
      errors: () => diagnostics.recent(),
    });
    reportDialog.open(suspectedRegion);
  };
  // One obvious action: a toolbar button, Alt+B, and a three-finger tap on touch screens.
  const reportButtons = ["btn-report", "m-btn-report"]
    .map((id) => document.getElementById(id))
    .filter((b): b is HTMLElement => b !== null);
  for (const b of reportButtons) b.addEventListener("click", () => openReport());
  onThreeFingerTap(canvas, () => openReport());

  // Where Browsish's drawing lastingly differs from Chromium's, as the mismatch watch saw it:
  // the report buttons get a dot, and Report marks the region.
  let suspectedRegion: MarkRect | null = null;
  const mismatchWatch = new MismatchWatch({
    state: () => ({
      url: currentUrl,
      frameSeq: Number(backend.latestStats()?.render.frameSeq ?? 0n),
      scrollY: localScrollY,
      tabId: activeTabId,
      comparable:
        isConnected &&
        !isPageLoading &&
        !mpActive &&
        !bareMode &&
        !isTabLink() &&
        document.visibilityState === "visible" &&
        !reportDialog?.isOpen &&
        Math.abs(viewZoom.getState().scale - 1) < 0.005 &&
        Math.abs(sceneViewportW - canvas.clientWidth) <= 1 &&
        Math.abs(sceneViewportH - canvas.clientHeight) <= 1,
    }),
    viewport: () => ({ w: sceneViewportW, h: sceneViewportH }),
    thumb: (maxWidth) => backend.captureThumb(maxWidth),
    chromium: async (tabId) => {
      const path = tabId ? `api/tabs/${tabId}/reference-frame.jpg` : "api/reference-frame.jpg";
      const res = await fetch(new URL(path, document.baseURI));
      if (!res.ok) return null;
      return { jpeg: await res.blob(), sceneSeq: Number(res.headers.get("X-Scene-Seq") ?? -1) };
    },
    onMismatch: (region) => {
      suspectedRegion = region;
      for (const b of reportButtons) {
        b.classList.toggle("suspect", region !== null);
        b.title = region
          ? "Browsish may be drawing part of this page differently from Chromium: report it"
          : "Saw something wrong? Report it with a replay of the last few seconds (Alt+B)";
      }
      if (region) diagnostics.add("warn", "Browsish's drawing differs lastingly from Chromium's in", region);
    },
  });
  mismatchWatch.start();

  (window as unknown as Record<string, unknown>).__browsish = {
    navigate: (url: string) => {
      if (!url.trim()) return;
      setLoadingUi(true, true);
      backend.navigate(url);
    },
    tabCreate: (url = "") => {
      if (document.body.classList.contains("browsish-readonly")) return;
      pendingTabSelectId = null;
      setLoadingUi(true, true);
      backend.tabCreate(url);
    },
    tabSelect: (tabId: number) => selectTabOptimistic(tabId),
    tabClose: (tabId: number) => closeTab(tabId),
    setSidebarCollapsed: (collapsed: boolean) => setSidebarCollapsed(collapsed),
    toggleSidebar: () => setSidebarCollapsed(!sidebarCollapsed),
    revealChrome: () => chromeAutoHide.reveal(),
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
    /** The flight recording of the last few seconds (docs/RECORDING.md). */
    exportRecordingBase64: async () => {
      const recording = await backend.exportRecording();
      return "bytes" in recording ? { base64: uint8ToBase64(recording.bytes) } : recording;
    },
    captureFrameSnapshot: async () => {
      const { png, stats } = await backend.captureFrame();
      const s = stats?.render;
      return {
        pngBase64: png ? uint8ToBase64(png) : "",
        scrollX: stats?.localScrollX ?? localScrollX,
        scrollY: stats?.localScrollY ?? localScrollY,
        serverScrollX: stats?.serverScrollX ?? 0,
        serverScrollY: stats?.serverScrollY ?? 0,
        frameSeq: Number(s?.frameSeq ?? 0n),
        lastSceneLayers: s?.lastSceneLayers ?? 0,
      };
    },
    getState: viewerState,
  };

  (window as unknown as Record<string, unknown>).__browsishBench = {
    reset: () => {
      mainRafDeltas.length = 0;
      mainJankFrames = 0;
      mainMaxGapMs = 0;
      lastMainRaf = performance.now();
      backend.resetBench();
    },
    snapshot: benchSnapshot,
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
    } else {
      multiplayer?.reposition();
      collab?.reposition();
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

  onLayoutSettled = () => syncViewportResize(false);
  applyPreFetchResize = (w: number, h: number, dpr: number) => {
    if (w <= 0 || h <= 0) return;
    lastAppliedW = w;
    lastAppliedH = h;
    lastAppliedDpr = dpr;
    lastOrientationLandscape = w >= h;
    viewZoom.setViewport(w, h);
    backend?.resize(w, h, dpr);
  };

  const ro = new ResizeObserver(() => {
    if (sidebarAnimating || chromeAnimating) return;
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
    if (document.body.classList.contains("browsish-readonly")) return;
    closeContextMenu();
    pendingTabSelectId = null;
    cursorRegions = null;
    lastHitPassThrough = false;
    localScrollX = 0;
    localScrollY = 0;
    presentedTransform = null;
    presentedMpScrollY = 0;
    resetMpDocScroll();
    resetClickTracking();
    resetViewZoomState();
    chromeAutoHide.resetForNavigation(0);
    setLoadingUi(true, true);
    backend.tabCreate("");
    if (!isUrlLocked()) {
      urlInput.focus();
      urlInput.select();
    }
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
  if (!(urlInput as unknown as { __browsishSelectAllWired?: boolean }).__browsishSelectAllWired) {
    (urlInput as unknown as { __browsishSelectAllWired?: boolean }).__browsishSelectAllWired = true;
    let urlInputSelectAllOnMouseUp = false;
    urlInput.addEventListener("mousedown", () => {
      if (document.activeElement !== urlInput) {
        urlInputSelectAllOnMouseUp = true;
      }
    });
    urlInput.addEventListener("focus", () => {
      urlInput.select();
    });
    urlInput.addEventListener("mouseup", (e) => {
      if (urlInputSelectAllOnMouseUp) {
        urlInputSelectAllOnMouseUp = false;
        e.preventDefault();
        urlInput.select();
      }
    });
    urlInput.addEventListener("blur", () => {
      urlInputSelectAllOnMouseUp = false;
    });
  }
  urlForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (isUrlLocked()) {
      urlInput.blur();
      canvas.focus();
      return;
    }
    const target = urlInput.value.trim();
    if (!target) return;
    audioPlayer.unlock();
    resetMpDocScroll();
    chromeAutoHide.resetForNavigation(0);
    setLoadingUi(true, true);
    backend.navigate(target);
    canvas.focus();
  });
  btnBack.addEventListener("click", () => {
    resetMpDocScroll();
    chromeAutoHide.resetForNavigation(0);
    setLoadingUi(true, true);
    backend.navAction(0);
  });
  btnFwd.addEventListener("click", () => {
    resetMpDocScroll();
    chromeAutoHide.resetForNavigation(0);
    setLoadingUi(true, true);
    backend.navAction(1);
  });
  btnReload.addEventListener("click", () => {
    resetMpDocScroll();
    chromeAutoHide.resetForNavigation(0);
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
  const clicks = new ClickCounter();
  resetClickTracking = () => clicks.reset();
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
    preserveKeyboardFocus(canvas, mobileKbd);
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
  // In multiplayer mode, vertical document scrolling pans this viewer's independent
  // camera (`mpScrollY`) while the server extends virtual Chrome's viewport height.
  let mpFlingRaf = 0;
  const cancelMpFling = () => {
    if (mpFlingRaf) {
      cancelAnimationFrame(mpFlingRaf);
      mpFlingRaf = 0;
    }
  };
  const startMpFling = (vyPxPerMs: number): boolean => {
    cancelMpFling();
    const { fitScale, maxScrollY } = computeMpScrollBounds();
    if (!mpActive || maxScrollY <= 0.5 || Math.abs(vyPxPerMs) < 0.05) return false;
    let vy = vyPxPerMs / fitScale;
    let lastT = performance.now();
    const step = (now: number) => {
      const dt = Math.min(48, Math.max(1, now - lastT));
      lastT = now;
      const prev = mpScrollY;
      setLocalMpScroll(mpScrollY + vy * dt);
      vy *= Math.pow(0.95, dt / 16.67);
      if (Math.abs(vy) < 0.03 || Math.abs(mpScrollY - prev) < 0.05) {
        mpFlingRaf = 0;
        return;
      }
      mpFlingRaf = requestAnimationFrame(step);
    };
    mpFlingRaf = requestAnimationFrame(step);
    return true;
  };
  const handleScrollDelta = (rawX: number, rawY: number, deltaX: number, deltaY: number) => {
    cancelMpFling();
    const fit = currentSceneFit();
    const fitScale = fit.scale > 0 ? fit.scale : 1;
    if (!viewZoom.isZoomed()) {
      chromeAutoHide.onUserScrollIntent(deltaY);
      if (mpActive && Math.abs(deltaY) > 0.01) {
        const { maxScrollY } = computeMpScrollBounds();
        const unwindingSoloScroll = mpScrollY <= 0.5 && deltaY < 0 && localScrollY > 0.5;
        if (maxScrollY > 0.5 && !unwindingSoloScroll) {
          setLocalMpScroll(mpScrollY + deltaY / fitScale);
          const pagePt = viewToPage(rawX, rawY);
          lastPointerX = pagePt.x;
          lastPointerY = pagePt.y;
          const sx = deltaX / fitScale;
          if (Math.abs(sx) > 0.01) {
            backend.wheel(pagePt.x, pagePt.y, sx, 0);
          }
          return;
        }
      }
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
    if (Math.abs(remDeltaY) > 0.01) {
      chromeAutoHide.onUserScrollIntent(remDeltaY);
    }
    if (mpActive && Math.abs(remDeltaY) > 0.01) {
      const { maxScrollY } = computeMpScrollBounds();
      const unwindingSoloScroll = mpScrollY <= 0.5 && remDeltaY < 0 && localScrollY > 0.5;
      if (maxScrollY > 0.5 && !unwindingSoloScroll) {
        setLocalMpScroll(mpScrollY + remDeltaY / fitScale);
        const pagePt = viewToPage(rawX, rawY);
        lastPointerX = pagePt.x;
        lastPointerY = pagePt.y;
        const sx = remDeltaX / fitScale;
        if (Math.abs(sx) > 0.01) {
          backend.wheel(pagePt.x, pagePt.y, sx, 0);
        }
        return;
      }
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
    nativePanEnabled: () => window.__BROWSISH_NATIVE__?.handlesTouchScroll?.() ?? false,
    onTouchStart: () => {
      flushPendingMove();
      closeSelectPopup(true);
      closeContextMenu();
      audioPlayer.unlock();
    },
    isEditableTap: (rawX, rawY) => {
      const { x, y } = viewToPage(rawX, rawY);
      return hitTestLocalCursor(x, y, true)?.editable ?? false;
    },
    onTap: (rawX, rawY, clickCount) => {
      flushPendingMove();
      audioPlayer.unlock();
      const { x, y } = viewToPage(rawX, rawY);
      lastPointerX = x;
      lastPointerY = y;
      const hit = hitTestLocalCursor(x, y, true);
      if (hit) {
        lastHitPassThrough = hit.passThrough;
        setCanvasCursor(CURSOR_CSS[hit.cursor] ?? "default");
      }
      const wireBtn = wireButton(0, Math.max(1, clickCount));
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
      if (mpActive && computeMpScrollBounds().maxScrollY > 0.5) {
        return startMpFling(vy);
      }
      return backend.fling(rawX, rawY, vx, vy);
    },
    onCancelFling: () => {
      cancelMpFling();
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
    const clickCount = clicks.press(e.button, x, y, e.timeStamp);
    backend.pointer(1, wireButton(e.button, clickCount), x, y, modifiersFromEvent(e));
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
    backend.pointer(2, wireButton(e.button, clicks.current()), x, y, modifiersFromEvent(e));
  });
  canvas.addEventListener("pointercancel", (e) => {
    if (e.pointerType === "touch") return;
    flushPendingMove();
    isPointerDragging = false;
    const rect = canvas.getBoundingClientRect();
    const { x, y } = viewToPage(e.clientX - rect.left, e.clientY - rect.top);
    backend.pointer(2, 0, x, y, 0);
  });
  canvas.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "touch") return;
    if (!isPointerDragging) {
      backend.presenceUpdate("", 0);
    }
  });
  canvas.addEventListener("dragstart", (e) => e.preventDefault());
  canvas.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (bareMode) return;
    closeSelectPopup(true);
    const rect = canvas.getBoundingClientRect();
    const rawX = e.clientX - rect.left;
    const rawY = e.clientY - rect.top;
    const { x, y } = viewToPage(rawX, rawY);
    if (x < 0 || y < 0 || x > sceneViewportW || y > sceneViewportH) {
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
  onCanvasWheel = (e: WheelEvent) => {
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
  };
  canvas.addEventListener("wheel", onCanvasWheel, { passive: false });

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
    if (accel && !e.shiftKey && e.code === "KeyL") {
      e.preventDefault();
      if (isUrlLocked()) return;
      chromeAutoHide.reveal();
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
      if (
        e.code === "KeyW" &&
        activeTabId !== 0 &&
        !document.body.classList.contains("browsish-readonly") &&
        (!isTabLink() || currentTabs.length > 1)
      ) {
        e.preventDefault();
        closeTab(activeTabId);
        return;
      }
      if (e.code === "KeyH" && !bareMode) {
        e.preventDefault();
        setHudVisible(!hudVisible);
        return;
      }
      if (e.code === "KeyB") {
        e.preventDefault();
        openReport();
        return;
      }
      if (e.code === "KeyS" && !bareMode) {
        e.preventDefault();
        setSidebarCollapsed(!sidebarCollapsed);
        return;
      }
      if (e.code === "KeyI" && !bareMode && devtools?.canOpen()) {
        e.preventDefault();
        devtools.toggle();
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
    if (e.altKey && e.shiftKey && !accel && e.code === "KeyJ" && !bareMode && devtools?.canOpen()) {
      e.preventDefault();
      devtools.open({ panel: "console" });
      return;
    }
    if (
      !bareMode &&
      devtools?.canOpen() &&
      (Boolean(window.__BROWSISH_NATIVE__) ||
        window.matchMedia?.("(display-mode: standalone)").matches)
    ) {
      const isDevToolsToggle =
        e.key === "F12" ||
        (e.metaKey && e.altKey && !e.ctrlKey && e.code === "KeyI") ||
        (e.ctrlKey && e.shiftKey && !e.metaKey && e.code === "KeyI");
      if (isDevToolsToggle) {
        e.preventDefault();
        devtools.toggle();
        return;
      }
      const isConsoleOpen =
        (e.metaKey && e.altKey && !e.ctrlKey && e.code === "KeyJ") ||
        (e.ctrlKey && e.shiftKey && !e.metaKey && e.code === "KeyJ");
      if (isConsoleOpen) {
        e.preventDefault();
        devtools.open({ panel: "console" });
        return;
      }
    }
  });

  // Keyboard forwarding + remote editing shortcuts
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
        const native = (window as unknown as { __BROWSISH_NATIVE__?: { requestPaste?: () => void } })
          .__BROWSISH_NATIVE__;
        if (native && typeof native.requestPaste === "function") {
          e.preventDefault();
          native.requestPaste();
          return;
        }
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
    if (
      e.key === "PageUp" ||
      e.key === "ArrowUp" ||
      e.key === "Home" ||
      (e.code === "Space" && e.shiftKey)
    ) {
      chromeAutoHide.onUserScrollIntent(-1);
    } else if (
      e.key === "PageDown" ||
      e.key === "ArrowDown" ||
      e.key === "End" ||
      (e.code === "Space" && !e.shiftKey)
    ) {
      chromeAutoHide.onUserScrollIntent(1);
    }
    e.preventDefault();
    backend.key(0, modifiersFromEvent(e), e.code, e.key, keyText(e));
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
      recorderHudLine(latest.recorder),
    ];
    if (Math.abs(zoomState.scale - 1) > 0.005) {
      lines.push(
        `<span class="k">zoom    </span> <span class="v">${Math.round(zoomState.scale * 100)}%</span> <span class="k">(${Math.round(zoomState.panX)}, ${Math.round(zoomState.panY)})</span>`,
      );
    }
    hud.innerHTML = lines.join("<br/>");
  }, 150);
}

/** The stats HUD's line on the flight recorder: what it costs per frame and keyframe, and holds. */
function recorderHudLine(r: RecorderStats | null): string {
  const label = `<span class="k">record  </span> `;
  if (!r) return `${label}<span class="k">off</span>`;
  if (r.unavailable && r.heldBytes === 0) return `${label}<span class="k">${r.unavailable}</span>`;
  const mb = (n: number) => (n / 1048576).toFixed(1);
  return (
    `${label}<span class="v">${r.msPerFrame.toFixed(3)}ms/f</span> ` +
    `<span class="k">(peak ${r.peakFrameMs.toFixed(2)} / kf ${r.lastKeyframeMs.toFixed(1)}, max ${r.peakKeyframeMs.toFixed(1)}ms)</span> ` +
    `<span class="v">${mb(r.heldBytes)}/${mb(r.maxBytes)}MB</span> ` +
    `<span class="k">${(r.spanMs / 1000).toFixed(1)}s</span>`
  );
}

boot().catch((err) => {
  const hud = document.getElementById("hud");
  if (hud) hud.textContent = `Fatal: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});
