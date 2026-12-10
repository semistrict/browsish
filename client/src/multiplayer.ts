// Multiplayer client controller: live interpolated remote cursors, click ripples,
// typing badges, peer screen-bound outlines, Fit / 1:1 view toggle, and toolbar presence UI.

import {
  PEER_FLAG_CURSOR_VISIBLE,
  PEER_FLAG_READ_ONLY,
  PEER_FLAG_TAB_LINK,
  PEER_FLAG_TYPING,
  SEAT_SPECTATOR,
  type MultiplayerPeer,
} from "./bvs/types.ts";
import { computeMultiplayerSceneFit } from "./renderer/viewport.ts";
import { hasBouncerAvatar, renderPeerAvatarSvg } from "./avatar.ts";

export const MP_NAME_STORAGE_KEY = "browsish.mp.name";

export interface MultiplayerSnapshot {
  selfPeerId: number;
  maxSeats: number;
  sharedViewportW: number;
  sharedViewportH: number;
  peers: MultiplayerPeer[];
}

export function argbToCssHex(argb: number): string {
  const rgb = (argb >>> 0) & 0xffffff;
  return `#${rgb.toString(16).padStart(6, "0")}`;
}

export function peerInitials(name: string, seat: number): string {
  const clean = name.trim();
  if (!clean) {
    return seat === SEAT_SPECTATOR ? "V" : `P${seat + 1}`;
  }
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  if (/^player\s*\d+$/i.test(clean)) {
    const num = clean.replace(/\D+/g, "");
    return `P${num || seat + 1}`;
  }
  return clean.slice(0, 2).toUpperCase();
}

/**
 * Returns the ViewZoom scale that displays the shared envelope scene at exact 1:1 native
 * CSS pixels inside a smaller local viewport (1.0 when the local viewport already fits 1:1).
 */
export function computeOneToOneZoom(
  localW: number,
  localH: number,
  sceneW: number,
  sceneH: number,
): number {
  const fit = computeMultiplayerSceneFit(localW, localH, sceneW, sceneH, 0);
  if (fit.scale <= 0 || fit.scale >= 0.995) {
    return 1;
  }
  return Math.min(5, Math.max(1, 1 / fit.scale));
}

export interface DocHeightTrackerState {
  docH: number;
  lastViewportH: number;
  lastRawContentH: number;
}

export function emptyDocHeightState(): DocHeightTrackerState {
  return { docH: 0, lastViewportH: 0, lastRawContentH: 0 };
}

/**
 * Tracks a page's true document height independent of multiplayer virtual-viewport inflation.
 * When Chrome's viewport grows taller than a finite page (e.g. Hacker News), CSSOM reports
 * `contentH === viewportH`; keeping `docH` anchored prevents an infinite-scroll feedback loop.
 */
export function reconcileDocumentContentHeight(
  prev: DocHeightTrackerState,
  viewportH: number,
  rawContentH: number,
  mpActive: boolean,
  maxVirtualH = 16384,
): DocHeightTrackerState {
  const vh = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 0;
  const rc = Number.isFinite(rawContentH) && rawContentH > 0 ? rawContentH : vh;
  if (vh <= 0) return prev;

  const vpGrew = prev.lastViewportH > 0 && vh > prev.lastViewportH + 1;
  const contentGrew = prev.lastRawContentH > 0 && rc > prev.lastRawContentH + 1;
  const dv = vh - prev.lastViewportH;
  const dc = rc - prev.lastRawContentH;

  let nextDocH = prev.docH;
  if (prev.docH <= 0 || !mpActive) {
    nextDocH = rc;
  } else if (rc > vh + 1) {
    // Document genuinely overflows the current viewport. Ignore 100vh-coupled stretch
    // that expands 1:1 with the viewport right after a virtual resize.
    if (!(vpGrew && contentGrew && dc <= dv + 32)) {
      nextDocH = rc;
    }
  } else if (!vpGrew) {
    // Viewport did not grow and the document fits within it: allow shrinking cleanly.
    nextDocH = Math.min(prev.docH, rc);
  }
  // If `vpGrew && rc <= vh + 1`, virtual Chrome reached or overshot the page's natural end:
  // keep `docH` anchored instead of letting `viewportH` pull `maxScrollY` downward.

  return {
    docH: Math.max(1, Math.min(maxVirtualH, nextDocH)),
    lastViewportH: vh,
    lastRawContentH: rc,
  };
}

/** Peers currently viewing `activeTabId` (always includes self when present). */
export function peersOnTab(
  state: MultiplayerSnapshot | null,
  activeTabId: number,
): MultiplayerPeer[] {
  if (!state) return [];
  const selfPeer = state.peers.find((p) => p.peerId === state.selfPeerId) ?? null;
  const effectiveTabId = activeTabId > 0 ? activeTabId : (selfPeer?.tabId ?? 0);
  return state.peers.filter((p) => {
    if (p.peerId === state.selfPeerId) return true;
    if (effectiveTabId > 0 && p.tabId > 0 && p.tabId !== effectiveTabId) return false;
    return true;
  });
}

/** Remote peers whose cursors should be drawn on the current tab. */
export function visibleRemotePeers(
  state: MultiplayerSnapshot | null,
  activeTabId: number,
): MultiplayerPeer[] {
  if (!state) return [];
  return state.peers.filter((p) => {
    if (p.peerId === state.selfPeerId) return false;
    if (p.seat === SEAT_SPECTATOR) return false;
    if ((p.flags & PEER_FLAG_CURSOR_VISIBLE) === 0) return false;
    if (activeTabId > 0 && p.tabId > 0 && p.tabId !== activeTabId) return false;
    return Number.isFinite(p.cursorX) && Number.isFinite(p.cursorY);
  });
}

export interface SharedTabLinkSummary {
  tabId: number;
  canView: boolean;
  canControl: boolean;
  lockedSites: string[];
  unlocked: boolean;
  opened: boolean;
}

export interface TabShareBadgeInfo {
  shared: boolean;
  live: boolean;
  canControl: boolean;
  livePeers: MultiplayerPeer[];
  shareLink: SharedTabLinkSummary | null;
  label: string;
  detail: string;
}

/**
 * Computes whether a tab in the left sidebar is shared — either because tab-link viewers
 * are currently on it, or because it has an active share link — along with the inline badge
 * label and detailed hover tooltip.
 */
export function computeTabShareInfo(
  tabId: number,
  activeTabId: number,
  totalTabs: number,
  mp: MultiplayerSnapshot | null,
  sharedLinksByTab: ReadonlyMap<number, SharedTabLinkSummary>,
): TabShareBadgeInfo {
  const shareLink = sharedLinksByTab.get(tabId) ?? null;
  const serverMarksTabLinks = mp
    ? mp.peers.some((p) => (p.flags & PEER_FLAG_TAB_LINK) !== 0)
    : false;
  const livePeers = mp
    ? mp.peers.filter((p) => {
        if (p.peerId === mp.selfPeerId) return false;
        const isTabLinkPeer = (p.flags & PEER_FLAG_TAB_LINK) !== 0;
        if (!isTabLinkPeer) {
          // Whole-browser viewers (e.g. another tab/device of the same browser) follow
          // whichever tab is active and do not mean this individual tab was shared.
          // For pre-rebuild servers that do not emit PEER_FLAG_TAB_LINK yet, still
          // recognize peers pinned to another tab, or peers on a tab whose share link
          // has actually been opened.
          if (p.tabId <= 0) return false;
          if (p.tabId === activeTabId && (serverMarksTabLinks || !shareLink?.opened)) {
            return false;
          }
        }
        if (p.tabId === tabId) return true;
        return isTabLinkPeer && p.tabId === 0 && (totalTabs === 1 || tabId === activeTabId);
      })
    : [];

  if (livePeers.length === 0 && !shareLink) {
    return {
      shared: false,
      live: false,
      canControl: false,
      livePeers: [],
      shareLink: null,
      label: "",
      detail: "",
    };
  }

  const live = livePeers.length > 0;
  const anyLiveControl = livePeers.some(
    (p) => p.seat !== SEAT_SPECTATOR && (p.flags & PEER_FLAG_READ_ONLY) === 0,
  );
  const canControl = anyLiveControl || Boolean(shareLink?.canControl);

  const label = live && livePeers.length > 1 ? `Shared · ${livePeers.length}` : "Shared";

  const parts: string[] = [];
  if (live) {
    const names = livePeers.map((p) =>
      p.name.trim() || (p.seat === SEAT_SPECTATOR ? "Viewer" : `Player ${p.seat + 1}`),
    );
    const access = anyLiveControl ? "can control" : "view only";
    parts.push(`Live with ${names.join(", ")} (${access})`);
  }
  if (shareLink) {
    const kind = shareLink.canControl ? "Control link active" : "View link active";
    const scope = shareLink.unlocked
      ? " (any site)"
      : shareLink.lockedSites.length > 0
        ? ` (locked to ${shareLink.lockedSites.join(", ")})`
        : "";
    parts.push(`${kind}${scope}`);
  }

  return {
    shared: true,
    live,
    canControl,
    livePeers,
    shareLink,
    label,
    detail: `Shared tab — ${parts.join(" · ")}`,
  };
}

export interface MultiplayerCallbacks {
  pageToView: (x: number, y: number) => { x: number; y: number };
  getLocalViewport: () => { w: number; h: number };
  getActiveTabId: () => number;
  getZoomScale: () => number;
  setZoom: (scale: number, originX?: number, originY?: number) => void;
  resetZoom: () => void;
  sendPresence: (name: string, cursorVisible: 0 | 1 | 2) => void;
  setLocalScrollY: (scrollY: number) => void;
  isReadOnlyLink: () => boolean;
  focusCanvas: () => void;
}

interface CursorVisual {
  root: HTMLDivElement;
  svg: SVGSVGElement;
  avatarEl: HTMLSpanElement;
  avatarKey: string;
  label: HTMLSpanElement;
  typing: HTMLSpanElement;
  ring: HTMLDivElement;
  curX: number;
  curY: number;
  targetX: number;
  targetY: number;
  lastClickSeq: number;
  color: string;
  visible: boolean;
}

const CURSOR_ARROW_SVG = `<svg viewBox="0 0 22 22" width="20" height="20" aria-hidden="true">
  <path d="M4.2 2.4L18.4 12.1L11.7 13.1L8.9 19.3L4.2 2.4Z"
    fill="currentColor" stroke="#070b14" stroke-width="1.8" stroke-linejoin="round" />
</svg>`;

export class MultiplayerController {
  private snapshot: MultiplayerSnapshot | null = null;
  private readonly cursors = new Map<number, CursorVisual>();
  private readonly peerAvatars = new Map<number, unknown>();
  private readonly cursorLayer: HTMLDivElement;
  private readonly boundsLayer: HTMLDivElement;
  private readonly scrollbarEl: HTMLDivElement;
  private readonly scrollbarPeersEl: HTMLDivElement;
  private readonly scrollbarThumbEl: HTMLDivElement;
  private readonly spectatorBanner: HTMLDivElement;
  private readonly pillBtn: HTMLButtonElement;
  private readonly popover: HTMLDivElement;
  private readonly nameInput: HTMLInputElement;
  private readonly peerListEl: HTMLDivElement;
  private readonly summaryEl: HTMLDivElement;
  private readonly viewModeBtn: HTMLButtonElement;
  private readonly toggleCursorsInput: HTMLInputElement;
  private readonly toggleBoundsInput: HTMLInputElement;

  private readonly wrap: HTMLElement;
  private readonly cb: MultiplayerCallbacks;
  private readonly bareMode: boolean;

  private showCursors = true;
  private showBounds = false;
  private hoveredPeerId: number | null = null;
  private popoverOpen = false;
  private animRafId = 0;
  private savedName = "";
  private scrollActive = false;
  private localScrollY = 0;
  private maxScrollY = 0;
  private visibleSceneH = 0;
  private docContentH = 0;
  private lastPeersBarSig = "";

  constructor(
    wrap: HTMLElement,
    chromeHeader: HTMLElement | null,
    cb: MultiplayerCallbacks,
    bareMode: boolean,
  ) {
    this.wrap = wrap;
    this.cb = cb;
    this.bareMode = bareMode;
    try {
      this.savedName = (localStorage.getItem(MP_NAME_STORAGE_KEY) ?? "").trim().slice(0, 28);
    } catch {
      this.savedName = "";
    }

    this.boundsLayer = document.createElement("div");
    this.boundsLayer.id = "mp-bounds-layer";
    this.boundsLayer.setAttribute("aria-hidden", "true");

    this.cursorLayer = document.createElement("div");
    this.cursorLayer.id = "mp-cursor-layer";
    this.cursorLayer.setAttribute("aria-hidden", "true");

    this.spectatorBanner = document.createElement("div");
    this.spectatorBanner.id = "mp-spectator-banner";
    this.spectatorBanner.setAttribute("role", "status");
    this.spectatorBanner.hidden = true;

    this.scrollbarEl = document.createElement("div");
    this.scrollbarEl.id = "mp-scrollbar";
    this.scrollbarEl.hidden = true;
    this.scrollbarPeersEl = document.createElement("div");
    this.scrollbarPeersEl.className = "mp-sb-peers";
    this.scrollbarThumbEl = document.createElement("div");
    this.scrollbarThumbEl.className = "mp-sb-thumb";
    this.scrollbarEl.append(this.scrollbarPeersEl, this.scrollbarThumbEl);
    this.wireScrollbarInteraction();

    this.wrap.append(this.boundsLayer, this.cursorLayer, this.scrollbarEl, this.spectatorBanner);

    this.pillBtn = document.createElement("button");
    this.pillBtn.id = "mp-pill";
    this.pillBtn.type = "button";
    this.pillBtn.hidden = true;
    this.pillBtn.setAttribute("aria-haspopup", "dialog");
    this.pillBtn.setAttribute("aria-expanded", "false");
    this.pillBtn.title = "Multiplayer session";

    this.popover = document.createElement("div");
    this.popover.id = "mp-popover";
    this.popover.setAttribute("role", "dialog");
    this.popover.setAttribute("aria-label", "Multiplayer session");
    this.popover.hidden = true;

    const head = document.createElement("div");
    head.className = "mp-pop-head";
    this.summaryEl = document.createElement("div");
    this.summaryEl.className = "mp-pop-summary";
    this.viewModeBtn = document.createElement("button");
    this.viewModeBtn.type = "button";
    this.viewModeBtn.className = "mp-mode-btn";
    this.viewModeBtn.hidden = true;
    this.viewModeBtn.addEventListener("click", () => this.toggleFitOneToOne());
    head.append(this.summaryEl, this.viewModeBtn);

    this.peerListEl = document.createElement("div");
    this.peerListEl.className = "mp-peer-list";

    const nameRow = document.createElement("form");
    nameRow.className = "mp-name-row";
    const nameLabel = document.createElement("label");
    nameLabel.textContent = "Your name";
    nameLabel.htmlFor = "mp-name-input";
    this.nameInput = document.createElement("input");
    this.nameInput.id = "mp-name-input";
    this.nameInput.type = "text";
    this.nameInput.maxLength = 28;
    this.nameInput.placeholder = "Display name…";
    this.nameInput.value = this.savedName;
    const nameSave = document.createElement("button");
    nameSave.type = "submit";
    nameSave.className = "mp-name-save";
    nameSave.textContent = "Set";
    nameRow.append(nameLabel, this.nameInput, nameSave);
    nameRow.addEventListener("submit", (e) => {
      e.preventDefault();
      this.commitDisplayName();
    });
    this.nameInput.addEventListener("blur", () => this.commitDisplayName());

    const toggles = document.createElement("div");
    toggles.className = "mp-toggles";
    const makeToggle = (labelText: string, initial: boolean, onChange: (v: boolean) => void) => {
      const lbl = document.createElement("label");
      lbl.className = "mp-toggle";
      const inp = document.createElement("input");
      inp.type = "checkbox";
      inp.checked = initial;
      inp.addEventListener("change", () => onChange(inp.checked));
      const span = document.createElement("span");
      span.textContent = labelText;
      lbl.append(inp, span);
      toggles.appendChild(lbl);
      return inp;
    };
    this.toggleCursorsInput = makeToggle("Remote cursors", true, (v) => {
      this.showCursors = v;
      this.cursorLayer.style.display = v ? "" : "none";
    });
    this.toggleBoundsInput = makeToggle("Screen outlines", false, (v) => {
      this.showBounds = v;
      this.renderBounds();
    });

    this.popover.append(head, this.peerListEl, nameRow, toggles);

    if (!this.bareMode && chromeHeader) {
      const menuBtn = chromeHeader.querySelector("#btn-menu");
      if (menuBtn) {
        chromeHeader.insertBefore(this.pillBtn, menuBtn);
      } else {
        chromeHeader.appendChild(this.pillBtn);
      }
      document.body.appendChild(this.popover);
    }

    this.pillBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.setPopoverOpen(!this.popoverOpen);
    });
    window.addEventListener("pointerdown", (e) => {
      if (
        this.popoverOpen &&
        !this.popover.contains(e.target as Node) &&
        !this.pillBtn.contains(e.target as Node)
      ) {
        this.setPopoverOpen(false);
      }
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.popoverOpen) {
        this.setPopoverOpen(false);
        this.cb.focusCanvas();
      }
    });
  }

  getSavedName(): string {
    return this.savedName;
  }

  /** Updates connected peers' Bouncer procedural avatars (keyed by peerId). */
  setPeerAvatars(avatars: Record<string, unknown> | null | undefined): void {
    this.peerAvatars.clear();
    if (avatars && typeof avatars === "object") {
      for (const [key, val] of Object.entries(avatars)) {
        const pid = Number(key);
        if (Number.isFinite(pid) && hasBouncerAvatar(val)) {
          this.peerAvatars.set(pid, val);
        }
      }
    }
    this.renderChrome();
    this.syncCursors();
  }

  getSnapshot(): MultiplayerSnapshot | null {
    return this.snapshot;
  }

  onConnected(): void {
    if (this.savedName) {
      this.cb.sendPresence(this.savedName, 2);
    }
  }

  update(next: MultiplayerSnapshot): void {
    this.snapshot = next;
    this.syncCursors();
    this.renderBounds();
    this.renderScrollbar();
    this.renderChrome();
  }

  setScrollMetrics(
    active: boolean,
    localScrollY: number,
    maxScrollY: number,
    visibleSceneH: number,
    docContentH: number,
  ): void {
    this.scrollActive = active;
    this.localScrollY = localScrollY;
    this.maxScrollY = maxScrollY;
    this.visibleSceneH = visibleSceneH;
    this.docContentH = docContentH;
    this.renderScrollbar();
  }

  reposition(): void {
    this.applyCursorPositionsImmediate();
    this.renderBounds();
    this.renderScrollbar();
    this.updateViewModeButton();
  }

  onActiveTabChanged(): void {
    this.syncCursors();
    this.renderBounds();
    this.renderScrollbar();
    this.renderChrome();
  }

  dispose(): void {
    if (this.animRafId) {
      cancelAnimationFrame(this.animRafId);
      this.animRafId = 0;
    }
    this.boundsLayer.remove();
    this.cursorLayer.remove();
    this.scrollbarEl.remove();
    this.spectatorBanner.remove();
    this.pillBtn.remove();
    this.popover.remove();
  }

  private wireScrollbarInteraction(): void {
    let dragging = false;
    let dragOffsetY = 0;
    const scrollFromClientY = (clientY: number, useThumbOffset: boolean) => {
      if (!this.scrollActive || this.maxScrollY <= 0.5) return;
      const trackRect = this.scrollbarEl.getBoundingClientRect();
      const thumbH = this.scrollbarThumbEl.getBoundingClientRect().height || 28;
      const usable = Math.max(1, trackRect.height - thumbH);
      const top = useThumbOffset
        ? clientY - trackRect.top - dragOffsetY
        : clientY - trackRect.top - thumbH * 0.5;
      const ratio = Math.max(0, Math.min(1, top / usable));
      this.cb.setLocalScrollY(ratio * this.maxScrollY);
    };
    this.scrollbarEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement)?.classList.contains("mp-sb-peer")) return;
      e.preventDefault();
      e.stopPropagation();
      const thumbRect = this.scrollbarThumbEl.getBoundingClientRect();
      const onThumb = e.target === this.scrollbarThumbEl;
      dragging = true;
      dragOffsetY = onThumb ? e.clientY - thumbRect.top : thumbRect.height * 0.5;
      this.scrollbarEl.setPointerCapture(e.pointerId);
      if (!onThumb) {
        scrollFromClientY(e.clientY, false);
      }
    });
    this.scrollbarEl.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      e.preventDefault();
      scrollFromClientY(e.clientY, true);
    });
    const endDrag = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      try {
        this.scrollbarEl.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    };
    this.scrollbarEl.addEventListener("pointerup", endDrag);
    this.scrollbarEl.addEventListener("pointercancel", endDrag);
  }

  private renderScrollbar(): void {
    if (this.bareMode || !this.scrollActive || this.maxScrollY <= 1 || this.docContentH <= 1) {
      this.scrollbarEl.hidden = true;
      return;
    }
    this.scrollbarEl.hidden = false;
    const trackH = Math.max(0, this.cb.getLocalViewport().h - 8);
    if (trackH <= 0) return;
    const totalH = Math.max(this.docContentH, this.visibleSceneH + this.maxScrollY);
    const thumbH = Math.max(28, Math.min(trackH, (this.visibleSceneH / totalH) * trackH));
    const usable = Math.max(0, trackH - thumbH);
    const ratio = this.maxScrollY > 0 ? Math.max(0, Math.min(1, this.localScrollY / this.maxScrollY)) : 0;
    this.scrollbarThumbEl.style.height = `${thumbH.toFixed(1)}px`;
    this.scrollbarThumbEl.style.transform = `translate3d(0, ${(ratio * usable).toFixed(2)}px, 0)`;

    const st = this.snapshot;
    if (!st) {
      if (this.lastPeersBarSig !== "") {
        this.lastPeersBarSig = "";
        this.scrollbarPeersEl.replaceChildren();
      }
      return;
    }
    const activeTabId = this.cb.getActiveTabId();
    const parts: string[] = [`${trackH.toFixed(0)}:${totalH.toFixed(0)}:${activeTabId}`];
    for (const p of st.peers) {
      if (p.peerId === st.selfPeerId || p.seat === SEAT_SPECTATOR) continue;
      if (activeTabId > 0 && p.tabId > 0 && p.tabId !== activeTabId) continue;
      parts.push(
        `${p.peerId}:${Math.round(p.scrollY)}:${Math.round(p.viewportH)}:${p.color}:${p.name}`,
      );
    }
    const peersSig = parts.join("|");
    if (peersSig === this.lastPeersBarSig) return;
    this.lastPeersBarSig = peersSig;

    this.scrollbarPeersEl.replaceChildren();
    for (const p of st.peers) {
      if (p.peerId === st.selfPeerId || p.seat === SEAT_SPECTATOR) continue;
      if (activeTabId > 0 && p.tabId > 0 && p.tabId !== activeTabId) continue;
      const top = Math.max(0, Math.min(trackH - 6, (p.scrollY / totalH) * trackH));
      const h = Math.max(8, Math.min(trackH - top, ((p.viewportH || this.visibleSceneH) / totalH) * trackH));
      const marker = document.createElement("button");
      marker.type = "button";
      marker.className = "mp-sb-peer";
      marker.style.top = `${top.toFixed(1)}px`;
      marker.style.height = `${h.toFixed(1)}px`;
      marker.style.background = argbToCssHex(p.color);
      marker.title = `${p.name} (y=${Math.round(p.scrollY)}) — click to jump`;
      marker.addEventListener("click", (e) => {
        e.stopPropagation();
        this.cb.setLocalScrollY(p.scrollY);
        this.cb.focusCanvas();
      });
      this.scrollbarPeersEl.appendChild(marker);
    }
  }

  public togglePopover(): void {
    this.setPopoverOpen(!this.popoverOpen);
  }

  private setPopoverOpen(open: boolean): void {
    this.popoverOpen = open;
    this.popover.hidden = !open;
    this.pillBtn.setAttribute("aria-expanded", open ? "true" : "false");
    this.pillBtn.classList.toggle("open", open);
    if (!open && this.hoveredPeerId !== null) {
      this.hoveredPeerId = null;
      this.renderBounds();
    }
    if (open) {
      const rect = this.pillBtn.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        this.popover.style.top = `${Math.round(rect.bottom + 8)}px`;
        this.popover.style.right = `${Math.max(10, Math.round(window.innerWidth - rect.right))}px`;
      } else {
        this.popover.style.top = "";
        this.popover.style.right = "";
      }
      this.renderChrome();
    }
  }

  private commitDisplayName(): void {
    const clean = this.nameInput.value.trim().slice(0, 28);
    if (clean === this.savedName) return;
    this.savedName = clean;
    try {
      if (clean) localStorage.setItem(MP_NAME_STORAGE_KEY, clean);
      else localStorage.removeItem(MP_NAME_STORAGE_KEY);
    } catch {
      // ignore storage restrictions
    }
    if (clean) {
      this.cb.sendPresence(clean, 2);
    }
  }

  private toggleFitOneToOne(): void {
    if (!this.snapshot) return;
    const local = this.cb.getLocalViewport();
    const oneToOne = computeOneToOneZoom(
      local.w,
      local.h,
      this.snapshot.sharedViewportW,
      this.snapshot.sharedViewportH,
    );
    if (this.cb.getZoomScale() > 1.02 || oneToOne <= 1.02) {
      this.cb.resetZoom();
    } else {
      this.cb.setZoom(oneToOne, 0, 0);
    }
    this.updateViewModeButton();
    this.cb.focusCanvas();
  }

  private updateViewModeButton(): void {
    if (!this.snapshot) {
      this.viewModeBtn.hidden = true;
      return;
    }
    const local = this.cb.getLocalViewport();
    const oneToOne = computeOneToOneZoom(
      local.w,
      local.h,
      this.snapshot.sharedViewportW,
      this.snapshot.sharedViewportH,
    );
    if (oneToOne <= 1.02 && this.cb.getZoomScale() <= 1.02) {
      this.viewModeBtn.hidden = true;
      return;
    }
    this.viewModeBtn.hidden = false;
    const zoomed = this.cb.getZoomScale() > 1.02;
    this.viewModeBtn.textContent = zoomed ? "Fit screen" : "1:1 pan";
    this.viewModeBtn.title = zoomed
      ? "Scale the shared viewport to fit your window"
      : "Zoom to native 1:1 pixels and pan around the shared viewport";
  }

  private renderChrome(): void {
    const st = this.snapshot;
    if (!st) {
      this.pillBtn.hidden = true;
      this.spectatorBanner.hidden = true;
      return;
    }
    const tabPeers = peersOnTab(st, this.cb.getActiveTabId());
    const seatedPeers = tabPeers.filter((p) => p.seat !== SEAT_SPECTATOR);
    const allSeatedCount = st.peers.reduce(
      (acc, p) => acc + (p.seat !== SEAT_SPECTATOR ? 1 : 0),
      0,
    );
    const selfPeer = st.peers.find((p) => p.peerId === st.selfPeerId) ?? null;
    const isOverflowSpectator =
      selfPeer !== null &&
      selfPeer.seat === SEAT_SPECTATOR &&
      !this.cb.isReadOnlyLink() &&
      allSeatedCount >= st.maxSeats;

    if (isOverflowSpectator && !this.bareMode) {
      this.spectatorBanner.textContent = `Watching (${allSeatedCount}/${st.maxSeats} players active) — you’ll get a seat automatically when one opens`;
      this.spectatorBanner.hidden = false;
    } else {
      this.spectatorBanner.hidden = true;
    }

    const showPill = !this.bareMode && (tabPeers.length > 1 || isOverflowSpectator);
    this.pillBtn.hidden = !showPill;
    if (!showPill) {
      if (this.popoverOpen) this.setPopoverOpen(false);
      return;
    }

    // Build compact avatar stack pill
    this.pillBtn.replaceChildren();
    const stack = document.createElement("span");
    stack.className = "mp-avatar-stack";
    for (const p of seatedPeers.slice(0, st.maxSeats)) {
      const dot = document.createElement("span");
      dot.className = "mp-avatar-dot";
      const color = argbToCssHex(p.color);
      const av = this.peerAvatars.get(p.peerId);
      if (av) {
        dot.classList.add("has-avatar");
        dot.innerHTML = renderPeerAvatarSvg(av, p.name, color, 20, { title: p.name });
      } else {
        dot.style.background = color;
        dot.textContent = peerInitials(p.name, p.seat);
      }
      if (p.peerId === st.selfPeerId) dot.classList.add("self");
      if ((p.flags & PEER_FLAG_TYPING) !== 0 || p.buttons !== 0) dot.classList.add("active");
      stack.appendChild(dot);
    }
    const count = document.createElement("span");
    count.className = "mp-pill-count";
    count.textContent = `${seatedPeers.length}/${st.maxSeats}`;
    this.pillBtn.append(stack, count);

    const local = this.cb.getLocalViewport();
    const sharedW = Math.round(st.sharedViewportW);
    const sharedH = Math.round(st.sharedViewportH);
    if (sharedW > local.w + 4 || sharedH > local.h + 4) {
      const dim = document.createElement("span");
      dim.className = "mp-pill-dims";
      dim.textContent = `${sharedW}×${sharedH}`;
      this.pillBtn.appendChild(dim);
    }

    if (!this.popoverOpen) return;

    this.summaryEl.textContent = `Multiplayer · ${seatedPeers.length}/${st.maxSeats} seats · ${sharedW}×${sharedH}`;
    this.updateViewModeButton();
    this.toggleCursorsInput.checked = this.showCursors;
    this.toggleBoundsInput.checked = this.showBounds;

    this.peerListEl.replaceChildren();
    for (const p of tabPeers) {
      const row = document.createElement("div");
      row.className = "mp-peer-row";
      const isSelf = p.peerId === st.selfPeerId;
      const isSeated = p.seat !== SEAT_SPECTATOR;
      const color = argbToCssHex(p.color);

      const left = document.createElement("div");
      left.className = "mp-peer-left";
      const av = this.peerAvatars.get(p.peerId);
      if (av) {
        const avEl = document.createElement("span");
        avEl.className = "mp-peer-avatar";
        avEl.innerHTML = renderPeerAvatarSvg(av, p.name, color, 20, { title: p.name });
        left.appendChild(avEl);
      } else {
        const swatch = document.createElement("span");
        swatch.className = "mp-peer-swatch";
        swatch.style.background = color;
        left.appendChild(swatch);
      }
      const nameSpan = document.createElement("span");
      nameSpan.className = "mp-peer-name";
      nameSpan.textContent = isSelf ? `${p.name} (you)` : p.name;
      left.append(nameSpan);

      if ((p.flags & PEER_FLAG_TYPING) !== 0) {
        const badge = document.createElement("span");
        badge.className = "mp-peer-activity";
        badge.textContent = "typing…";
        left.appendChild(badge);
      }

      const right = document.createElement("div");
      right.className = "mp-peer-meta";
      const seatTag = isSeated
        ? `P${p.seat + 1}`
        : (p.flags & PEER_FLAG_READ_ONLY) !== 0
          ? "Watching"
          : "Waiting";
      const dims =
        p.viewportW > 0 && p.viewportH > 0
          ? `${Math.round(p.viewportW)}×${Math.round(p.viewportH)}`
          : "";
      const scrollTag = p.scrollY > 4 ? `y=${Math.round(p.scrollY)}` : "";
      right.textContent = [seatTag, dims, scrollTag].filter(Boolean).join(" · ");

      row.append(left, right);
      if (!isSelf && isSeated && this.scrollActive) {
        row.style.cursor = "pointer";
        row.title = `Jump to ${p.name}’s scroll position (y=${Math.round(p.scrollY)})`;
        row.addEventListener("click", () => {
          this.cb.setLocalScrollY(p.scrollY);
          this.cb.focusCanvas();
        });
      }
      row.addEventListener("pointerenter", () => {
        this.hoveredPeerId = p.peerId;
        this.renderBounds();
      });
      row.addEventListener("pointerleave", () => {
        if (this.hoveredPeerId === p.peerId) {
          this.hoveredPeerId = null;
          this.renderBounds();
        }
      });
      this.peerListEl.appendChild(row);
    }
  }

  private renderBounds(): void {
    const st = this.snapshot;
    const tabPeers = st ? peersOnTab(st, this.cb.getActiveTabId()) : [];
    if (!st || tabPeers.length < 2 || (!this.showBounds && this.hoveredPeerId === null)) {
      if (this.boundsLayer.childElementCount > 0) {
        this.boundsLayer.replaceChildren();
      }
      return;
    }
    this.boundsLayer.replaceChildren();

    for (const p of tabPeers) {
      if (p.seat === SEAT_SPECTATOR || p.viewportW <= 0 || p.viewportH <= 0) continue;
      if (!this.showBounds && this.hoveredPeerId !== p.peerId) continue;

      const peerScrollY = Number.isFinite(p.scrollY) ? Math.max(0, p.scrollY) : 0;
      const tl = this.cb.pageToView(0, peerScrollY);
      const br = this.cb.pageToView(p.viewportW, peerScrollY + p.viewportH);
      const w = Math.max(0, br.x - tl.x);
      const h = Math.max(0, br.y - tl.y);
      if (w < 8 || h < 8) continue;

      const box = document.createElement("div");
      box.className = "mp-screen-bound";
      const color = argbToCssHex(p.color);
      box.style.left = `${tl.x}px`;
      box.style.top = `${tl.y}px`;
      box.style.width = `${w}px`;
      box.style.height = `${h}px`;
      box.style.borderColor = color;
      if (this.hoveredPeerId === p.peerId) {
        box.classList.add("highlighted");
      }

      const tag = document.createElement("span");
      tag.className = "mp-screen-bound-tag";
      tag.style.background = color;
      const scrollSuffix = peerScrollY > 4 ? ` · y=${Math.round(peerScrollY)}` : "";
      tag.textContent = `${p.name} · ${Math.round(p.viewportW)}×${Math.round(p.viewportH)}${scrollSuffix}`;
      box.appendChild(tag);
      this.boundsLayer.appendChild(box);
    }
  }

  private syncCursors(): void {
    const activeTabId = this.cb.getActiveTabId();
    const visible = visibleRemotePeers(this.snapshot, activeTabId);
    const keepIds = new Set<number>();
    let needsAnim = false;

    for (const p of visible) {
      keepIds.add(p.peerId);
      const color = argbToCssHex(p.color);
      let vis = this.cursors.get(p.peerId);
      if (!vis) {
        const root = document.createElement("div");
        root.className = "mp-cursor";
        root.style.color = color;

        const ring = document.createElement("div");
        ring.className = "mp-cursor-ring";
        ring.style.borderColor = color;

        const svgWrap = document.createElement("span");
        svgWrap.className = "mp-cursor-arrow";
        svgWrap.innerHTML = CURSOR_ARROW_SVG;
        const svg = svgWrap.firstElementChild as SVGSVGElement;

        const pill = document.createElement("div");
        pill.className = "mp-cursor-pill";
        pill.style.background = color;
        const avatarEl = document.createElement("span");
        avatarEl.className = "mp-cursor-avatar";
        avatarEl.hidden = true;
        const label = document.createElement("span");
        label.className = "mp-cursor-name";
        const typing = document.createElement("span");
        typing.className = "mp-cursor-typing";
        typing.textContent = "•••";
        pill.append(avatarEl, label, typing);

        root.append(ring, svgWrap, pill);
        this.cursorLayer.appendChild(root);

        vis = {
          root,
          svg,
          avatarEl,
          avatarKey: "",
          label,
          typing,
          ring,
          curX: p.cursorX,
          curY: p.cursorY,
          targetX: p.cursorX,
          targetY: p.cursorY,
          lastClickSeq: p.clickSeq,
          color,
          visible: true,
        };
        this.cursors.set(p.peerId, vis);
      } else {
        if (vis.color !== color) {
          vis.color = color;
          vis.root.style.color = color;
          vis.ring.style.borderColor = color;
          const pill = vis.label.parentElement;
          if (pill) pill.style.background = color;
        }
        if (p.clickSeq !== vis.lastClickSeq) {
          vis.lastClickSeq = p.clickSeq;
          this.spawnClickRipple(p.cursorX, p.cursorY, color);
        }
        vis.targetX = p.cursorX;
        vis.targetY = p.cursorY;
        if (Math.hypot(vis.targetX - vis.curX, vis.targetY - vis.curY) > 0.4) {
          needsAnim = true;
        }
      }

      const peerAv = this.peerAvatars.get(p.peerId);
      const nextAvKey = peerAv ? JSON.stringify(peerAv) : "";
      if (vis.avatarKey !== nextAvKey) {
        vis.avatarKey = nextAvKey;
        if (peerAv) {
          vis.avatarEl.innerHTML = renderPeerAvatarSvg(peerAv, p.name, color, 16, {
            title: p.name,
            shapeOverride: "none",
          });
          vis.avatarEl.hidden = false;
        } else {
          vis.avatarEl.replaceChildren();
          vis.avatarEl.hidden = true;
        }
      }

      if (vis.label.textContent !== p.name) {
        vis.label.textContent = p.name;
      }
      vis.typing.hidden = (p.flags & PEER_FLAG_TYPING) === 0;
      vis.root.classList.toggle("pressed", p.buttons !== 0);
      this.positionCursor(vis);
    }

    for (const [id, vis] of this.cursors.entries()) {
      if (!keepIds.has(id)) {
        vis.root.remove();
        this.cursors.delete(id);
      }
    }

    if (needsAnim && !this.animRafId) {
      this.scheduleAnimation();
    }
  }

  private spawnClickRipple(sceneX: number, sceneY: number, color: string): void {
    if (!this.showCursors) return;
    const pt = this.cb.pageToView(sceneX, sceneY);
    const ripple = document.createElement("div");
    ripple.className = "mp-click-ripple";
    ripple.style.left = `${pt.x}px`;
    ripple.style.top = `${pt.y}px`;
    ripple.style.borderColor = color;
    this.cursorLayer.appendChild(ripple);
    window.setTimeout(() => ripple.remove(), 480);
  }

  private positionCursor(vis: CursorVisual): void {
    const pt = this.cb.pageToView(vis.curX, vis.curY);
    vis.root.style.transform = `translate3d(${pt.x.toFixed(1)}px, ${pt.y.toFixed(1)}px, 0)`;
  }

  private applyCursorPositionsImmediate(): void {
    for (const vis of this.cursors.values()) {
      this.positionCursor(vis);
    }
  }

  private scheduleAnimation(): void {
    this.animRafId = requestAnimationFrame(() => {
      this.animRafId = 0;
      let more = false;
      const alpha = 0.36;
      for (const vis of this.cursors.values()) {
        const dx = vis.targetX - vis.curX;
        const dy = vis.targetY - vis.curY;
        if (Math.abs(dx) < 0.35 && Math.abs(dy) < 0.35) {
          vis.curX = vis.targetX;
          vis.curY = vis.targetY;
        } else {
          vis.curX += dx * alpha;
          vis.curY += dy * alpha;
          more = true;
        }
        this.positionCursor(vis);
      }
      if (more) {
        this.scheduleAnimation();
      }
    });
  }
}
