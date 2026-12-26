// Extension popups and side panels, presented as Chrome presents them: a popup is a
// bubble hanging from its toolbar button over the live page, at the size Chrome gives it,
// and closes when focus leaves it; a side panel is docked beside the page, which narrows
// to make room. Each surface streams over a connection of its own (`/ws/surface`), so the
// page keeps streaming underneath and other viewers keep their own view of it.
//
// A renderer and a connection take longer to start than a popup takes to load, over a distant
// link by seconds. So one of each stands by, and the next surface to open appears in it.

import { bubblePlace, type BubblePlace } from "./bubble";
import { CURSOR_CSS, type TabInfo } from "./bvs/types";
import { ClickCounter, keyText, modifiersFromEvent, REMOTE_EDIT_CODES, wireButton } from "./input";
import type { RemoteView, RemoteViewEvent } from "./remote_view";
import { TouchController } from "./renderer/touch";
import { computeSceneFit, viewPointToScene } from "./renderer/viewport";

/** The surface to show: an open one, or the next to open with an id above `after` (ids only grow). */
export type SurfaceChoice = { tab: number } | { after: number };

export interface SurfaceHost {
  /** Read-only viewers see surfaces but cannot use or close them. */
  readonly readOnly: boolean;
  /** Connects `canvas` to the surface `choice` picks. */
  createView(
    canvas: HTMLCanvasElement,
    choice: SurfaceChoice,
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
const NO_ZOOM = { scale: 1, panX: 0, panY: 0 };
const SURFACE_KINDS: ReadonlySet<TabInfo["kind"]> = new Set(["extension_popup", "extension_side_panel"]);

interface SurfaceEvents {
  /** The server said which surface this is. */
  onNamed?(): void;
  /** The surface's size changed (and on its first frame). */
  onScene?(): void;
  /** The surface shows, drawn, in the box last set. */
  onDrawn?(): void;
  /** Chrome closed the surface. */
  onClosed?(): void;
  /** Escape was pressed in the surface. */
  onEscape?(): void;
}

/** A canvas streaming one surface and forwarding the viewer's input to it. */
class SurfaceCanvas {
  readonly canvas = document.createElement("canvas");
  /** The surface's tab id; null while the one asked for has yet to open. */
  tabId: number | null;
  /** The surface's CSS size, known from its first frame. */
  scene: { w: number; h: number } | null = null;
  /** The canvas's CSS size. */
  box = { w: 1, h: 1 };
  /** The size asked for, which `box` takes once the surface is drawn at it. */
  private nextBox: { w: number; h: number; dpr: number } | null = null;
  private view: RemoteView | null = null;
  private disposed = false;
  private touch: TouchController | null = null;
  private moveFrame = 0;

  constructor(
    private readonly host: SurfaceHost,
    private readonly choice: SurfaceChoice,
    private events: SurfaceEvents = {},
  ) {
    this.tabId = "tab" in choice ? choice.tab : null;
    this.canvas.className = "ext-surface-canvas undrawn";
    this.canvas.tabIndex = 0;
    if (!host.readOnly) this.bindInput();
    host.createView(this.canvas, choice, (ev) => this.onEvent(ev)).then(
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
        this.events.onClosed?.();
      },
    );
  }

  /** Whether surface `tabId` is one this canvas still waits to be told it shows. */
  awaits(tabId: number): boolean {
    return this.tabId === null && "after" in this.choice && tabId > this.choice.after;
  }

  /** Puts the surface on the page, in `parent`, telling `events` from here on. */
  show(parent: HTMLElement, events: SurfaceEvents): void {
    this.events = events;
    parent.append(this.canvas);
    if (this.scene) events.onScene?.();
  }

  /**
   * Shows the surface in a `w`×`h` CSS box, where the renderer scales it to fit. The canvas takes
   * the size when it has been drawn at it, so that it never shows stretched or blank.
   */
  setBox(w: number, h: number): void {
    const dpr = this.host.devicePixelRatio();
    const next = this.nextBox;
    if (next && w === next.w && h === next.h && dpr === next.dpr) return;
    this.nextBox = { w, h, dpr };
    this.resizeView();
  }

  /** Whether the canvas has shown the surface yet. */
  get drawn(): boolean {
    return !this.canvas.classList.contains("undrawn");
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
    if (this.nextBox) this.view?.resize(this.nextBox.w, this.nextBox.h, this.nextBox.dpr);
  }

  private onEvent(ev: RemoteViewEvent): void {
    switch (ev.type) {
      case "tabList":
        this.tabId = ev.activeTabId;
        this.events.onNamed?.();
        break;
      case "sceneViewport":
        this.scene = { w: ev.viewportW, h: ev.viewportH };
        this.events.onScene?.();
        break;
      case "drawn":
        if (ev.viewportW !== this.nextBox?.w || ev.viewportH !== this.nextBox.h) break;
        this.box = { w: ev.viewportW, h: ev.viewportH };
        this.canvas.style.width = `${this.box.w}px`;
        this.canvas.style.height = `${this.box.h}px`;
        this.canvas.classList.remove("undrawn");
        this.events.onDrawn?.();
        break;
      case "pageMeta":
        this.canvas.style.cursor = CURSOR_CSS[ev.cursor] ?? "default";
        break;
      case "clipboardCopy":
        if (ev.text) navigator.clipboard?.writeText(ev.text).catch(() => {});
        break;
      case "fatalClose":
        this.events.onClosed?.();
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

  constructor(
    private readonly host: SurfaceHost,
    readonly target: TabInfo,
    readonly extensionId: string | null,
    readonly surface: SurfaceCanvas,
    events: { onDrawn(): void; onClosed(): void; onEscape(): void },
  ) {
    this.el.className = "ext-popup-bubble pending";
    this.el.setAttribute("role", "dialog");
    this.el.setAttribute("aria-label", `${host.describeExtension(extensionId).name} popup`);
    document.body.append(this.el);
    surface.show(this.el, {
      onScene: () => this.layout(),
      onDrawn: () => {
        this.place();
        this.reveal();
        events.onDrawn();
      },
      onClosed: events.onClosed,
      onEscape: events.onEscape,
    });
  }

  /** Chrome shows a popup once it has laid out, at its content's size. */
  private reveal(): void {
    if (!this.el.classList.contains("pending")) return;
    this.el.classList.remove("pending");
    if (!this.host.readOnly) this.surface.focus();
  }

  private anchored(): BubblePlace {
    return bubblePlace(this.host.popupAnchor(this.extensionId), this.host.contentArea());
  }

  /** Moves the bubble, at the size it has, to where it hangs. */
  private place(): void {
    const place = this.anchored();
    this.el.style.left = `${place.leftFor(this.surface.box.w)}px`;
    this.el.style.top = `${place.top}px`;
  }

  /**
   * Right-aligns the bubble with its toolbar button and hangs it just below, at 1:1
   * scale; shrinks it only when the window is too small to hold it.
   */
  layout(): void {
    const scene = this.surface.scene;
    if (!scene) return;
    const { maxWidth, maxHeight } = this.anchored();
    const scale = Math.min(1, maxWidth / scene.w, maxHeight / scene.h);
    this.surface.setBox(
      Math.max(1, Math.round(scene.w * scale)),
      Math.max(1, Math.round(scene.h * scale)),
    );
    this.place();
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
  private readonly body: HTMLElement;
  private readonly resizeObserver: ResizeObserver;

  constructor(
    host: SurfaceHost,
    readonly target: TabInfo,
    readonly extensionId: string | null,
    readonly surface: SurfaceCanvas,
    private readonly el: HTMLElement,
    events: { onDrawn(): void; onClosed(): void; onClose(): void },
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
    surface.show(this.body, {
      onScene: () => this.layout(),
      onDrawn: events.onDrawn,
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
  /** Shows the next surface to open. */
  private standby: SurfaceCanvas | null = null;
  /** Whether the browser has extensions that could open one. */
  private expected = false;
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
    const onDrawn = () => this.standBy();
    this.popup = this.reconcile(this.popup, this.newest(targets, "extension_popup"), (t, surface) => {
      return new PopupBubble(this.host, t, t.extensionId || null, surface, {
        onDrawn,
        onClosed: () => this.closed(t.tabId),
        onEscape: () => this.dismissPopup(true),
      });
    });
    const panelEl = this.panelEl;
    if (panelEl) {
      this.panel = this.reconcile(this.panel, this.newest(targets, "extension_side_panel"), (t, surface) => {
        return new SidePanel(this.host, t, t.extensionId || null, surface, panelEl, {
          onDrawn,
          onClosed: () => this.closed(t.tabId),
          onClose: () => this.dismissSidePanel(),
        });
      });
    }
    this.popup?.layout();
    this.standBy();
  }

  /** Says whether a popup or side panel may open: whether there are extensions to open one. */
  expect(expected: boolean): void {
    this.expected = expected;
    if (expected) this.standBy();
    else this.dropStandby();
  }

  /** Readies a surface for the next popup or side panel, once those showing are drawn. */
  private standBy(): void {
    if (this.standby || !this.expected || this.paused || this.host.readOnly) return;
    if ([this.popup, this.panel].some((shown) => shown && !shown.surface.drawn)) return;
    const open = this.targets.filter((t) => SURFACE_KINDS.has(t.kind)).map((t) => t.tabId);
    const standby = new SurfaceCanvas(
      this.host,
      { after: Math.max(0, ...open) },
      {
        onNamed: () => this.sync(this.targets),
        onClosed: () => {
          if (this.standby === standby) this.dropStandby();
        },
      },
    );
    this.standby = standby;
  }

  private dropStandby(): void {
    this.standby?.dispose();
    this.standby = null;
  }

  /**
   * A canvas showing `target`: the one standing by if it is what that shows. Null while that is
   * not known yet; its name comes about when the target list does, and brings another `sync`.
   */
  private claim(target: TabInfo): SurfaceCanvas | null {
    const standby = this.standby;
    if (standby?.awaits(target.tabId)) return null;
    if (standby?.tabId === target.tabId) {
      this.standby = null;
      return standby;
    }
    // One still waiting for a later surface than this new one belongs to an earlier browser start.
    if (standby?.tabId === null) this.dropStandby();
    return new SurfaceCanvas(this.host, { tab: target.tabId });
  }

  /** A paused viewer is disconnected; surfaces come back with the next target list. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.popup?.dispose();
      this.popup = null;
      this.panel?.dispose();
      this.panel = null;
      this.dropStandby();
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
    create: (target: TabInfo, surface: SurfaceCanvas) => T,
  ): T | null {
    if (current && current.target.tabId === next?.tabId) return current;
    current?.dispose();
    const surface = next && this.claim(next);
    return next && surface ? create(next, surface) : null;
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
