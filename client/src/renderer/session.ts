// One connection to the remote browser and the renderer drawing it: the page a viewer
// streams, or an extension popup or side panel shown next to it. Runs in the render
// worker or, without OffscreenCanvas, on the main thread; either way it reports to the UI
// through `RemoteViewEvent`s.

import {
  encodeA11yAction,
  encodeClientHello,
  encodeClipboardPaste,
  encodeContextMenuRequest,
  encodeFindInPage,
  encodeKeyEvent,
  encodeMediaFeedback,
  encodeNavAction,
  encodeNavigate,
  encodePointerEvent,
  encodePresenceUpdate,
  encodeScrollEvent,
  encodeSelectOption,
  encodeTabClose,
  encodeTabCreate,
  encodeTabSelect,
  encodeViewportResize,
} from "../bvs/codec";
import {
  MEDIA_CODEC_BIT_AV1,
  MEDIA_CODEC_BIT_H264,
  MEDIA_CODEC_BIT_VP8,
  MEDIA_CODEC_BIT_VP9,
  SEAT_SPECTATOR,
  type A11yActionKind,
  type ServerMessage,
} from "../bvs/types";
import { BvsAutoTransport } from "../transport/wt";
import { BrowsishRenderer, type RenderCanvas, type RenderMode } from "./engine";
import { ScrollWireCoalescer } from "./scroll";
import type {
  RemoteSessionConfig,
  RemoteViewCommands,
  RemoteViewEvent,
  RemoteViewStats,
} from "./worker-protocol";

export type RemoteViewEmit = (event: RemoteViewEvent, transfer?: Transferable[]) => void;

async function probeSupportedVideoCodecs(): Promise<number> {
  if (typeof VideoDecoder !== "function" || typeof VideoDecoder.isConfigSupported !== "function") {
    return 0;
  }
  const checks: Array<[number, string]> = [
    [MEDIA_CODEC_BIT_H264, "avc1.64002a"],
    [MEDIA_CODEC_BIT_VP8, "vp8"],
    [MEDIA_CODEC_BIT_VP9, "vp09.00.41.08"],
    [MEDIA_CODEC_BIT_AV1, "av01.0.08M.08"],
  ];
  let mask = 0;
  await Promise.all(
    checks.map(async ([bit, codec]) => {
      try {
        const res = await VideoDecoder.isConfigSupported({
          codec,
          codedWidth: 1280,
          codedHeight: 720,
        });
        if (res.supported) mask |= bit;
      } catch {
        // codec unsupported on this client
      }
    }),
  );
  return mask;
}

export class RemoteSession implements RemoteViewCommands {
  private readonly transport: BvsAutoTransport;
  private readonly scrollCoalescer: ScrollWireCoalescer;
  private inputSeq = 0n;
  private viewport: { w: number; h: number; dpr: number };
  private initialRoute: string | null;
  private lastActiveTabId = 0;
  private lastSceneW = 0;
  private lastSceneH = 0;
  private lastSceneClearColor = -1;
  private lastScrollSync = { x: Number.NaN, y: Number.NaN, atMs: 0 };
  private supportedVideoCodecs =
    MEDIA_CODEC_BIT_H264 | MEDIA_CODEC_BIT_VP8 | MEDIA_CODEC_BIT_VP9 | MEDIA_CODEC_BIT_AV1;
  private lastSentKbps = -1;
  private mediaFeedbackTimer: number | null = null;
  private connected = false;

  private constructor(
    private readonly renderer: BrowsishRenderer,
    private readonly config: RemoteSessionConfig,
    private readonly emit: RemoteViewEmit,
  ) {
    this.viewport = { w: config.viewportW, h: config.viewportH, dpr: config.dpr };
    this.initialRoute = config.initialRoute;
    renderer.resize(config.viewportW, config.viewportH, config.dpr);
    renderer.setKineticStepHandler((x, y, dx, dy) => this.wheel(x, y, dx, dy));
    renderer.setKeyframeRequestHandler((surfaceId) => {
      if (!this.connected) return;
      this.transport.send(
        encodeMediaFeedback(this.transport.getLastMileKbps(), this.supportedVideoCodecs, surfaceId),
      );
    });
    void probeSupportedVideoCodecs().then((mask) => {
      if (mask !== 0) {
        this.supportedVideoCodecs = mask;
        if (this.connected) {
          this.transport.send(encodeMediaFeedback(this.transport.getLastMileKbps(), mask, 0n));
        }
      }
    });
    this.mediaFeedbackTimer = globalThis.setInterval(() => {
      if (!this.connected) return;
      const kbps = this.transport.getLastMileKbps();
      if (kbps !== this.lastSentKbps) {
        this.lastSentKbps = kbps;
        this.transport.send(encodeMediaFeedback(kbps, this.supportedVideoCodecs, 0n));
      }
    }, 2000) as unknown as number;
    this.scrollCoalescer = new ScrollWireCoalescer((ev) => {
      this.transport.send(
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
    this.transport = new BvsAutoTransport(
      config.wsUrl,
      config.wtUrl,
      config.wtCertHashBase64,
      config.netProfile,
      {
        onOpen: () => this.onOpen(),
        onClose: () => {
          this.connected = false;
          this.emit({ type: "status", connected: false, transport: this.transport.kind() });
        },
        onFatalClose: (code, reason) => this.emit({ type: "fatalClose", code, reason }),
        onAsleep: () => {
          this.connected = false;
          this.emit({ type: "status", connected: false, transport: this.transport.kind() });
          this.emit({ type: "asleep" });
        },
        onMessage: (msg, byteLen, decodeMs) => {
          this.renderer.recordWireBytes(byteLen, decodeMs);
          this.renderer.handleMessage(msg);
          this.onServerMessage(msg);
        },
      },
    );
  }

  static async create(
    canvas: RenderCanvas,
    mode: RenderMode,
    forceSoftware: boolean,
    config: RemoteSessionConfig,
    emit: RemoteViewEmit,
  ): Promise<RemoteSession> {
    const renderer = await BrowsishRenderer.create(
      canvas,
      mode,
      mode === "OffscreenWorker",
      forceSoftware,
    );
    return new RemoteSession(renderer, config, emit);
  }

  private onOpen(): void {
    this.connected = true;
    this.emit({ type: "status", connected: true, transport: this.transport.kind() });
    const { w, h, dpr } = this.viewport;
    this.transport.send(encodeClientHello(w, h, dpr, this.config.clientName));
    const kbps = this.transport.getLastMileKbps();
    this.lastSentKbps = kbps;
    this.transport.send(encodeMediaFeedback(kbps, this.supportedVideoCodecs, 0n));
    if (this.initialRoute) {
      this.transport.send(encodeNavigate(this.initialRoute));
      this.initialRoute = null;
    }
  }

  private onServerMessage(msg: ServerMessage): void {
    switch (msg.kind) {
      case "PageMeta":
        this.emit({
          type: "pageMeta",
          url: msg.url,
          title: msg.title,
          cursor: msg.cursor,
          canGoBack: msg.canGoBack,
          canGoForward: msg.canGoForward,
          isLoading: msg.isLoading,
        });
        break;
      case "ClipboardCopy":
        this.emit({ type: "clipboardCopy", text: msg.text });
        break;
      case "TabList":
        if (msg.activeTabId !== this.lastActiveTabId) {
          this.lastActiveTabId = msg.activeTabId;
          this.resetScrollState();
        }
        this.emit({ type: "tabList", activeTabId: msg.activeTabId, tabs: msg.tabs });
        break;
      case "AccessibilityTree":
        this.emit({
          type: "a11yTree",
          treeSeq: msg.treeSeq,
          focusedNodeId: msg.focusedNodeId,
          nodes: msg.nodes,
        });
        break;
      case "AudioChunk": {
        const data = new Uint8Array(msg.data);
        this.emit(
          {
            type: "audioChunk",
            streamId: msg.streamId,
            codec: msg.codec,
            sampleRate: msg.sampleRate,
            channels: msg.channels,
            timestampUs: msg.timestampUs,
            data,
          },
          [data.buffer],
        );
        break;
      }
      case "FindResult":
        this.emit({
          type: "findResult",
          activeMatch: msg.activeMatch,
          totalMatches: msg.totalMatches,
        });
        break;
      case "SelectPopup":
        this.emit({
          type: "selectPopup",
          rect: msg.rect,
          selectedIndex: msg.selectedIndex,
          options: msg.options,
        });
        break;
      case "FileChooserOpened":
        this.emit({
          type: "fileChooserOpened",
          backendDomNodeId: msg.backendDomNodeId,
          multiple: msg.multiple,
        });
        break;
      case "DownloadReady":
        this.emit({
          type: "downloadReady",
          downloadId: msg.downloadId,
          filename: msg.filename,
          sizeBytes: msg.sizeBytes,
        });
        break;
      case "CursorRegions":
        this.emit({
          type: "cursorRegions",
          scrollX: msg.scrollX,
          scrollY: msg.scrollY,
          regions: msg.regions,
        });
        break;
      case "ContextMenu":
        this.emit({
          type: "contextMenu",
          x: msg.x,
          y: msg.y,
          linkUrl: msg.linkUrl,
          selectionText: msg.selectionText,
          isEditable: msg.isEditable,
          canGoBack: msg.canGoBack,
          canGoForward: msg.canGoForward,
        });
        break;
      case "SceneFrame":
        if (
          msg.viewportW > 0 &&
          msg.viewportH > 0 &&
          (msg.viewportW !== this.lastSceneW ||
            msg.viewportH !== this.lastSceneH ||
            msg.clearColor !== this.lastSceneClearColor)
        ) {
          this.lastSceneW = msg.viewportW;
          this.lastSceneH = msg.viewportH;
          this.lastSceneClearColor = msg.clearColor;
          this.emit({
            type: "sceneViewport",
            viewportW: msg.viewportW,
            viewportH: msg.viewportH,
            clearColor: msg.clearColor,
          });
        }
        this.syncScroll(false);
        break;
      case "MultiplayerState": {
        let seated = 0;
        for (const p of msg.peers) {
          if (p.seat !== SEAT_SPECTATOR) seated += 1;
        }
        this.renderer.setMultiplayerActive(seated > 1);
        this.emit({
          type: "multiplayerState",
          selfPeerId: msg.selfPeerId,
          maxSeats: msg.maxSeats,
          sharedViewportW: msg.sharedViewportW,
          sharedViewportH: msg.sharedViewportH,
          peers: msg.peers,
        });
        break;
      }
      default:
        break;
    }
  }

  /** Reports the document scroll offset (for cursor hit-testing), at most every `scrollSyncIntervalMs`. */
  private syncScroll(force: boolean): void {
    const sc = this.renderer.scroll.documentScrollOffsets();
    const x = Math.round(sc.localX);
    const y = Math.round(sc.localY);
    const last = this.lastScrollSync;
    if (x === last.x && y === last.y) return;
    const now = performance.now();
    if (!force && now - last.atMs < this.config.scrollSyncIntervalMs) return;
    this.lastScrollSync = { x, y, atMs: now };
    this.emit({ type: "scrollSync", localX: sc.localX, localY: sc.localY });
  }

  private resetScrollState(): void {
    this.scrollCoalescer.reset();
    this.renderer.cancelFling();
    this.renderer.scroll.reset();
    this.renderer.resetViewZoom();
  }

  resize(viewportW: number, viewportH: number, dpr: number): void {
    this.viewport = { w: viewportW, h: viewportH, dpr };
    this.renderer.resize(viewportW, viewportH, dpr);
    this.transport.send(encodeViewportResize(viewportW, viewportH, dpr));
  }

  navigate(url: string): void {
    this.transport.send(encodeNavigate(url));
  }

  navAction(action: 0 | 1 | 2): void {
    this.transport.send(encodeNavAction(action));
  }

  setNetProfile(profileId: string): void {
    this.transport.setNetProfile(profileId);
  }

  pointer(kind: 0 | 1 | 2, button: number, x: number, y: number, modifiers: number): void {
    this.inputSeq += 1n;
    this.transport.send(encodePointerEvent(this.inputSeq, kind, button, x, y, modifiers));
  }

  /** Scrolls locally at once (optimistic prediction) and tells the server, coalesced. */
  wheel(x: number, y: number, deltaX: number, deltaY: number): void {
    const scrollId = this.renderer.scroll.hitTest(x, y);
    if (scrollId === null) return;
    this.inputSeq += 1n;
    const pred = this.renderer.scroll.applyLocalDelta(scrollId, deltaX, deltaY, this.inputSeq);
    if (pred.changed) {
      this.renderer.noteLocalScroll();
      this.renderer.markDirty();
      this.syncScroll(false);
    }
    this.scrollCoalescer.enqueue({
      seq: this.inputSeq,
      scrollId,
      x,
      y,
      deltaX,
      deltaY,
      predX: pred.x,
      predY: pred.y,
    });
  }

  fling(x: number, y: number, vx: number, vy: number): boolean {
    return this.renderer.startFling(x, y, vx, vy);
  }

  cancelFling(): void {
    this.renderer.cancelFling();
    this.syncScroll(true);
  }

  key(kind: 0 | 1, modifiers: number, code: string, key: string, text: string): void {
    this.inputSeq += 1n;
    this.transport.send(encodeKeyEvent(this.inputSeq, kind, modifiers, code, key, text));
  }

  clipboardPaste(text: string): void {
    this.transport.send(encodeClipboardPaste(text));
  }

  tabCreate(url: string): void {
    this.resetScrollState();
    this.transport.send(encodeTabCreate(url));
  }

  tabSelect(tabId: number): void {
    this.resetScrollState();
    this.transport.send(encodeTabSelect(tabId));
  }

  tabClose(tabId: number): void {
    this.transport.send(encodeTabClose(tabId));
  }

  a11yAction(backendDomNodeId: number, action: A11yActionKind, value: string): void {
    this.transport.send(encodeA11yAction(backendDomNodeId, action, value));
  }

  findInPage(query: string, forward: boolean, next: boolean): void {
    this.transport.send(encodeFindInPage(query, forward, next));
  }

  selectOption(index: number): void {
    this.transport.send(encodeSelectOption(index));
  }

  requestContextMenu(x: number, y: number): void {
    this.transport.send(encodeContextMenuRequest(x, y));
  }

  setViewZoom(scale: number, originX: number, originY: number, panX?: number, panY?: number): void {
    if (typeof panX === "number" && typeof panY === "number") {
      this.renderer.setViewZoomState(scale, panX, panY);
    } else {
      this.renderer.setViewZoom(scale, originX, originY);
    }
  }

  resetBench(): void {
    this.renderer.resetPeaks();
  }

  setPaused(paused: boolean): void {
    this.transport.setPaused(paused);
  }

  presenceUpdate(name: string, cursorVisible: 0 | 1 | 2): void {
    if (!this.connected) return;
    this.transport.send(encodePresenceUpdate(name, cursorVisible));
  }

  setMultiplayerActive(active: boolean): void {
    this.renderer.setMultiplayerActive(active);
  }

  capturePng(): Uint8Array | null {
    return this.renderer.capturePng();
  }

  stats(): RemoteViewStats {
    const sc = this.renderer.scroll.documentScrollOffsets();
    return {
      render: this.renderer.getStats(),
      net: this.transport.getNetStats(),
      localScrollX: Math.round(sc.localX),
      localScrollY: Math.round(sc.localY),
      serverScrollX: Math.round(sc.serverX),
      serverScrollY: Math.round(sc.serverY),
    };
  }

  /** Closes the connection for good and frees the renderer. */
  dispose(): void {
    this.connected = false;
    if (this.mediaFeedbackTimer !== null) {
      clearInterval(this.mediaFeedbackTimer);
      this.mediaFeedbackTimer = null;
    }
    this.transport.close();
    this.scrollCoalescer.reset();
    this.renderer.destroy();
  }
}
