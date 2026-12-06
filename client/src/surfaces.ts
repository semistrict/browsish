// Extension popups and side panels, presented as Chrome presents them: a popup is a
// bubble hanging from its toolbar button over the live page, at the size Chrome gives it,
// and closes when focus leaves it; a side panel is docked beside the page, which narrows
// to make room. Each surface streams over a connection of its own (`/ws/surface`), so the
// page keeps streaming underneath and other viewers keep their own view of it.

import { CURSOR_CSS, type TabInfo } from "./bvs/types";
import { ClickCounter, keyText, modifiersFromEvent, REMOTE_EDIT_CODES, wireButton } from "./input";
import type { RemoteView, RemoteViewEvent } from "./remote_view";
import { TouchController } from "./renderer/touch";
import { computeSceneFit, viewPointToScene } from "./renderer/viewport";

export interface SurfaceHost {
  /** Read-only viewers see surfaces but cannot use or close them. */
  readonly readOnly: boolean;
  /** Connects `canvas` to surface `tabId`. */
  createView(
    canvas: HTMLCanvasElement,
    tabId: number,
    onEvent: (event: RemoteViewEvent) => void,
  ): Promise<RemoteView>;
  devicePixelRatio(): number;
  /** The page area, which surfaces are drawn over and beside. */
  contentArea(): DOMRect;
  /** The toolbar button a popup of `extensionId` hangs from, when it is on screen. */
  popupAnchor(extensionId: string | null): HTMLElement | null;
  /** Name and icon for a side panel's header. */
  describeExtension(extensionId: string | null): { name: string; iconUrl: string | null };
  /** Closes the popup through Chrome, as when it loses focus. */
  closePopup(): void;
  /** Closes the extension's side panel through Chrome, as its close button does. */
  closeSidePanel(extensionId: string): void;
  focusPage(): void;
}

/** Chrome's side panel width, until the panel's first frame says otherwise. */
const SIDE_PANEL_DEFAULT_WIDTH = 320;
/** Space kept between a popup and the window edges. */
const POPUP_MARGIN = 8;
/** Gap between a popup and the bottom of its toolbar button. */
const POPUP_ANCHOR_GAP = 4;
const NO_ZOOM = { scale: 1, panX: 0, panY: 0 };

interface SurfaceEvents {
  /** The surface's size changed (and on its first frame). */
  onScene(): void;
  /** Chrome closed the surface. */
  onClosed(): void;
  /** Escape was pressed in the surface. */
  onEscape?(): void;
}

/** A canvas streaming one surface and forwarding the viewer's input to it. */
class SurfaceCanvas {
  readonly canvas = document.createElement("canvas");
  /** The surface's CSS size, known from its first frame. */
  scene: { w: number; h: number } | null = null;
  view: RemoteView | null = null;
  private box = { w: 1, h: 1 };
  private disposed = false;
  private touch: TouchController | null = null;
  private moveFrame = 0;

  constructor(
    private readonly host: SurfaceHost,
    tabId: number,
    parent: HTMLElement,
    private readonly events: SurfaceEvents,
  ) {
    this.canvas.className = "ext-surface-canvas";
    this.canvas.tabIndex = 0;
    parent.append(this.canvas);
    if (!host.readOnly) this.bindInput();
    host.createView(this.canvas, tabId, (ev) => this.onEvent(ev)).then(
      (view) => {
        if (this.disposed) {
          view.dispose();
          return;
        }
        this.view = view;
        this.resizeView();
      },
      (err) => {
        console.error("extension surface failed to start:", err);
        events.onClosed();
      },
    );
  }

  /** Shows the surface in a `w`×`h` CSS box; the renderer scales it to fit. */
  setBox(w: number, h: number): void {
    if (w === this.box.w && h === this.box.h) return;
    this.box = { w, h };
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.resizeView();
  }

  focus(): void {
    this.canvas.focus({ preventScroll: true });
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.moveFrame);
    this.touch?.destroy();
    this.view?.dispose();
    this.view = null;
    this.canvas.remove();
  }

  private resizeView(): void {
    this.view?.resize(this.box.w, this.box.h, this.host.devicePixelRatio());
  }

  private onEvent(ev: RemoteViewEvent): void {
    switch (ev.type) {
      case "sceneViewport":
        this.scene = { w: ev.viewportW, h: ev.viewportH };
        this.events.onScene();
        break;
      case "pageMeta":
        this.canvas.style.cursor = CURSOR_CSS[ev.cursor] ?? "default";
        break;
      case "clipboardCopy":
        if (ev.text) navigator.clipboard?.writeText(ev.text).catch(() => {});
        break;
      case "fatalClose":
        this.events.onClosed();
        break;
      case "error":
        console.error("extension surface:", ev.message);
        break;
      default:
        break;
    }
  }

  /** CSS px per surface px. */
  private scale(): number {
    const scene = this.scene ?? this.box;
    return computeSceneFit(this.box.w, this.box.h, scene.w, scene.h).scale;
  }

  /** Maps a point in the canvas (CSS px) to surface coordinates. */
  private toScene(x: number, y: number): { x: number; y: number } {
    const scene = this.scene ?? this.box;
    return viewPointToScene(NO_ZOOM, computeSceneFit(this.box.w, this.box.h, scene.w, scene.h), x, y);
  }

  private eventPoint(e: MouseEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return this.toScene(e.clientX - rect.left, e.clientY - rect.top);
  }

  private bindInput(): void {
    const canvas = this.canvas;
    const clicks = new ClickCounter();
    let pendingMove: { x: number; y: number; buttons: number; modifiers: number } | null = null;
    const flushMove = () => {
      this.moveFrame = 0;
      const move = pendingMove;
      pendingMove = null;
      // Bit 7 on a move carries the held buttons (bits 0..2).
      if (move) this.view?.pointer(0, 0x80 | (move.buttons & 0x07), move.x, move.y, move.modifiers);
    };

    canvas.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      pendingMove = { ...this.eventPoint(e), buttons: e.buttons, modifiers: modifiersFromEvent(e) };
      if (!this.moveFrame) this.moveFrame = requestAnimationFrame(flushMove);
    });
    canvas.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch") return;
      e.preventDefault();
      this.focus();
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // synthetic event without an active pointer
      }
      cancelAnimationFrame(this.moveFrame);
      flushMove();
      const p = this.eventPoint(e);
      const count = clicks.press(e.button, p.x, p.y, e.timeStamp);
      this.view?.pointer(1, wireButton(e.button, count), p.x, p.y, modifiersFromEvent(e));
    });
    canvas.addEventListener("pointerup", (e) => {
      if (e.pointerType === "touch") return;
      cancelAnimationFrame(this.moveFrame);
      flushMove();
      const p = this.eventPoint(e);
      this.view?.pointer(2, wireButton(e.button, clicks.current()), p.x, p.y, modifiersFromEvent(e));
    });
    canvas.addEventListener("pointercancel", (e) => {
      if (e.pointerType === "touch") return;
      const p = this.eventPoint(e);
      this.view?.pointer(2, 0, p.x, p.y, 0);
    });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    canvas.addEventListener("dragstart", (e) => e.preventDefault());
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const p = this.eventPoint(e);
        const s = this.scale();
        this.view?.wheel(p.x, p.y, e.deltaX / s, e.deltaY / s);
      },
      { passive: false },
    );

    canvas.addEventListener("keydown", (e) => {
      const accel = e.metaKey || e.ctrlKey;
      if (accel) {
        if (e.code === "KeyV" && navigator.clipboard?.readText) {
          e.preventDefault();
          navigator.clipboard
            .readText()
            .then((text) => {
              if (text) this.view?.clipboardPaste(text);
            })
            .catch(() => {});
        } else if (REMOTE_EDIT_CODES.has(e.code)) {
          e.preventDefault();
          this.view?.key(0, modifiersFromEvent(e), e.code, e.key, "");
        }
        // Other shortcuts are the browser's (find, address bar, ...).
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      this.view?.key(0, modifiersFromEvent(e), e.code, e.key, keyText(e));
      if (e.key === "Escape") this.events.onEscape?.();
    });
    canvas.addEventListener("keyup", (e) => {
      if ((e.metaKey || e.ctrlKey) && !REMOTE_EDIT_CODES.has(e.code)) return;
      e.preventDefault();
      e.stopPropagation();
      this.view?.key(1, modifiersFromEvent(e), e.code, e.key, "");
    });
    canvas.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text/plain");
      e.stopPropagation();
      if (text) {
        e.preventDefault();
        this.view?.clipboardPaste(text);
      }
    });

    this.touch = new TouchController(canvas, {
      onTap: (x, y, clickCount) => {
        const p = this.toScene(x, y);
        const button = wireButton(0, Math.max(1, clickCount));
        this.view?.pointer(0, 0x80, p.x, p.y, 0);
        this.view?.pointer(1, button, p.x, p.y, 0);
        this.view?.pointer(2, button, p.x, p.y, 0);
        this.focus();
      },
      onScroll: (x, y, dx, dy) => {
        const p = this.toScene(x, y);
        const s = this.scale();
        this.view?.wheel(p.x, p.y, dx / s, dy / s);
      },
      onFling: (x, y, vx, vy) => {
        const p = this.toScene(x, y);
        const s = this.scale();
        return this.view?.fling(p.x, p.y, vx / s, vy / s) ?? false;
      },
      onCancelFling: () => this.view?.cancelFling(),
      onPinch: () => {},
      isZoomed: () => false,
      onResetZoom: () => {},
    });
  }
}

/** An action popup: a bubble under its toolbar button, over the page. */
class PopupBubble {
  readonly el = document.createElement("div");
  readonly surface: SurfaceCanvas;

  constructor(
    private readonly host: SurfaceHost,
    readonly target: TabInfo,
    readonly extensionId: string | null,
    events: { onClosed(): void; onEscape(): void },
  ) {
    this.el.className = "ext-popup-bubble pending";
    this.el.setAttribute("role", "dialog");
    this.el.setAttribute("aria-label", `${host.describeExtension(extensionId).name} popup`);
    document.body.append(this.el);
    this.surface = new SurfaceCanvas(host, target.tabId, this.el, {
      onScene: () => this.reveal(),
      onClosed: events.onClosed,
      onEscape: events.onEscape,
    });
  }

  /** Chrome shows a popup once it has laid out, at its content's size. */
  private reveal(): void {
    this.layout();
    if (!this.el.classList.contains("pending")) return;
    this.el.classList.remove("pending");
    if (!this.host.readOnly) this.surface.focus();
  }

  /**
   * Right-aligns the bubble with its toolbar button and hangs it just below, at 1:1
   * scale; shrinks it only when the window is too small to hold it.
   */
  layout(): void {
    const scene = this.surface.scene;
    if (!scene) return;
    const viewW = document.documentElement.clientWidth;
    const viewH = window.innerHeight;
    const anchorRect = this.host.popupAnchor(this.extensionId)?.getBoundingClientRect();
    const anchor = anchorRect && anchorRect.width > 0 ? anchorRect : null;
    const content = this.host.contentArea();
    const top = anchor
      ? Math.round(anchor.bottom + POPUP_ANCHOR_GAP)
      : Math.round(content.top + POPUP_MARGIN);
    const scale = Math.min(
      1,
      (viewW - 2 * POPUP_MARGIN) / scene.w,
      (viewH - top - POPUP_MARGIN) / scene.h,
    );
    const w = Math.max(1, Math.round(scene.w * scale));
    const h = Math.max(1, Math.round(scene.h * scale));
    const preferredLeft = anchor ? anchor.right - w : content.right - POPUP_MARGIN - w;
    const left = Math.max(POPUP_MARGIN, Math.min(Math.round(preferredLeft), viewW - POPUP_MARGIN - w));
    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
    this.surface.setBox(w, h);
  }

  contains(node: Node): boolean {
    return this.el.contains(node);
  }

  dispose(): void {
    this.surface.dispose();
    this.el.remove();
  }
}

/** A side panel, docked to the right of the page. */
class SidePanel {
  readonly surface: SurfaceCanvas;
  private readonly body: HTMLElement;
  private readonly resizeObserver: ResizeObserver;

  constructor(
    host: SurfaceHost,
    readonly target: TabInfo,
    readonly extensionId: string | null,
    private readonly el: HTMLElement,
    events: { onClosed(): void; onClose(): void },
  ) {
    const { name, iconUrl } = host.describeExtension(extensionId);
    const icon = el.querySelector<HTMLImageElement>(".ext-side-panel-icon");
    if (icon) {
      icon.hidden = !iconUrl;
      if (iconUrl) icon.src = iconUrl;
    }
    const title = el.querySelector(".ext-side-panel-name");
    if (title) title.textContent = name;
    const close = el.querySelector<HTMLButtonElement>(".ext-side-panel-close");
    if (close) {
      close.hidden = host.readOnly;
      close.onclick = () => events.onClose();
    }
    this.body = el.querySelector<HTMLElement>(".ext-side-panel-body") ?? el;
    el.style.width = `${SIDE_PANEL_DEFAULT_WIDTH}px`;
    el.classList.add("open");
    this.surface = new SurfaceCanvas(host, target.tabId, this.body, {
      onScene: () => this.layout(),
      onClosed: events.onClosed,
    });
    this.resizeObserver = new ResizeObserver(() => this.layout());
    this.resizeObserver.observe(this.body);
  }

  /** Docks at the panel's own width; shows it 1:1 unless the page area is too small. */
  layout(): void {
    const scene = this.surface.scene;
    if (!scene) return;
    const border = this.el.offsetWidth - this.el.clientWidth;
    this.el.style.width = `${scene.w + border}px`;
    const scale = Math.min(1, this.body.clientWidth / scene.w, this.body.clientHeight / scene.h);
    this.surface.setBox(
      Math.max(1, Math.round(scene.w * scale)),
      Math.max(1, Math.round(scene.h * scale)),
    );
  }

  dispose(): void {
    this.resizeObserver.disconnect();
    this.surface.dispose();
    this.el.classList.remove("open");
    this.el.style.width = "";
  }
}

/** Keeps the shown popup and side panel in step with the browser's targets. */
export class ExtensionSurfaces {
  private popup: PopupBubble | null = null;
  private panel: SidePanel | null = null;
  private targets: TabInfo[] = [];
  /** Surfaces this viewer closed, kept hidden until Chrome drops their targets. */
  private readonly dismissed = new Set<number>();
  private paused = false;

  constructor(
    private readonly host: SurfaceHost,
    private readonly panelEl: HTMLElement | null,
  ) {
    window.addEventListener("resize", () => this.popup?.layout(), { passive: true });
    // Capture phase: a click anywhere outside the popup closes it, as focus leaving a
    // Chrome popup does, and still reaches what was clicked.
    window.addEventListener("pointerdown", (e) => this.onPointerDown(e), true);
  }

  /** Call with every target list. */
  sync(targets: TabInfo[]): void {
    this.targets = targets;
    const open = new Set(targets.map((t) => t.tabId));
    for (const tabId of this.dismissed) {
      if (!open.has(tabId)) this.dismissed.delete(tabId);
    }
    if (this.paused) return;
    this.popup = this.reconcile(this.popup, this.newest(targets, "extension_popup"), (t) => {
      return new PopupBubble(this.host, t, t.extensionId || null, {
        onClosed: () => this.closed(t.tabId),
        onEscape: () => this.dismissPopup(true),
      });
    });
    const panelEl = this.panelEl;
    if (panelEl) {
      this.panel = this.reconcile(this.panel, this.newest(targets, "extension_side_panel"), (t) => {
        return new SidePanel(this.host, t, t.extensionId || null, panelEl, {
          onClosed: () => this.closed(t.tabId),
          onClose: () => this.dismissSidePanel(),
        });
      });
    }
    this.popup?.layout();
  }

  /** A paused viewer is disconnected; surfaces come back with the next target list. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.popup?.dispose();
      this.popup = null;
      this.panel?.dispose();
      this.panel = null;
    } else {
      this.sync(this.targets);
    }
  }

  /** The extension whose popup is showing. */
  popupExtensionId(): string | null {
    return this.popup?.extensionId ?? null;
  }

  /** Closes the popup, as focus leaving it does in Chrome. */
  dismissPopup(focusPage: boolean): void {
    const popup = this.popup;
    if (!popup) return;
    this.dismissed.add(popup.target.tabId);
    popup.dispose();
    this.popup = null;
    this.host.closePopup();
    if (focusPage) this.host.focusPage();
  }

  private dismissSidePanel(): void {
    const panel = this.panel;
    if (!panel) return;
    this.dismissed.add(panel.target.tabId);
    panel.dispose();
    this.panel = null;
    if (panel.extensionId) this.host.closeSidePanel(panel.extensionId);
    this.host.focusPage();
  }

  private newest(targets: TabInfo[], kind: TabInfo["kind"]): TabInfo | null {
    const shown = targets.filter((t) => t.kind === kind && !this.dismissed.has(t.tabId));
    return shown.at(-1) ?? null;
  }

  private reconcile<T extends { target: TabInfo; dispose(): void }>(
    current: T | null,
    next: TabInfo | null,
    create: (target: TabInfo) => T,
  ): T | null {
    if (current && current.target.tabId === next?.tabId) return current;
    current?.dispose();
    return next ? create(next) : null;
  }

  /** The server closed a surface's connection: Chrome closed it. */
  private closed(tabId: number): void {
    this.dismissed.add(tabId);
    if (this.popup?.target.tabId === tabId) {
      this.popup.dispose();
      this.popup = null;
    }
    if (this.panel?.target.tabId === tabId) {
      this.panel.dispose();
      this.panel = null;
    }
  }

  private onPointerDown(e: PointerEvent): void {
    const popup = this.popup;
    const target = e.target;
    if (!popup || this.host.readOnly || !(target instanceof Element)) return;
    if (popup.contains(target)) return;
    // The popup's own toolbar button toggles it closed (see ChromeUiController).
    if (popup.extensionId && target.closest(`[data-extension-id="${popup.extensionId}"]`)) return;
    this.dismissPopup(false);
  }
}
