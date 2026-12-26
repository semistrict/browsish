// One connection to the remote browser and the renderer drawing it: the page a viewer
// streams, or an extension popup or side panel shown next to it. Runs in the render
// worker or, without OffscreenCanvas, on the main thread; either way it reports to the UI
// through `RemoteViewEvent`s.
//
// Session and renderer form the render core: everything that changes them enters as a
// `CoreInput` (`input()`), and they read time and async completions from a `RenderHost`.
// A live session's host is a `FlightRecorder`, which keeps the last seconds replayable;
// replay/ runs such a recording through a session again (see docs/RECORDING.md).

import {
  encodeA11yAction,
  encodeClientHello,
  encodeClipboardPaste,
  encodeCollabAction,
  encodeContextMenuRequest,
  encodeFindInPage,
  encodeKeyEvent,
  encodeMediaFeedback,
  encodeMultiplayerScroll,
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
import { MessageDecoder } from "../bvs/patch";
import {
  MEDIA_CODEC_BIT_AV1,
  MEDIA_CODEC_BIT_H264,
  MEDIA_CODEC_BIT_VP8,
  MEDIA_CODEC_BIT_VP9,
  SEAT_SPECTATOR,
  type A11yActionKind,
  type Rect,
  type ServerMessage,
} from "../bvs/types";
import { FlightRecorder } from "../recorder/flight_recorder";
import { encodeRecording } from "../recorder/recording";
import { NET_PROFILES, type NetSimStats } from "../transport/netsim";
import {
  BvsAutoTransport,
  type SessionLinkCallbacks,
  type TransportKind,
} from "../transport/wt";
import { IoWorkerTransport } from "../transport/io_worker_client";
import { readSessionModeParam, type SessionJoinMode } from "../session_conflict";
import type { CoreInput, CoreState, LinkEvent } from "./core";
import {
  BrowsishRenderer,
  type FrameScrollSnapshot,
  type Thumb,
  type RenderCanvas,
  type RenderMode,
} from "./engine";
import type { FramePrint, RenderHost } from "./host";
import type { LayerPainters } from "./paint_probe";
import { ScrollWire } from "./scroll";
import type {
  RecordingExport,
  RemoteSessionConfig,
  RemoteViewCommands,
  RemoteViewEvent,
  RemoteViewStats,
} from "./worker-protocol";

export type RemoteViewEmit = (event: RemoteViewEvent, transfer?: Transferable[]) => void;

/** What a session needs of its connection to the browser (`BvsAutoTransport` when live). */
export interface SessionLink {
  send(bytes: Uint8Array): void;
  kind(): TransportKind;
  getLastMileKbps(): number;
  getNetStats(): NetSimStats;
  setNetProfile(profileId: string): void;
  setPaused(paused: boolean): void;
  setSessionMode(mode: SessionJoinMode): void;
  close(): void;
}

/** `kind` of a press, for `key()` and for `pointer()`. */
const KEY_DOWN = 0;
const POINTER_DOWN = 1;

/** A link to nowhere, for a session replaying a recording. */
const DETACHED_LINK: SessionLink = {
  send: () => {},
  kind: () => "WebSocket",
  getLastMileKbps: () => 0,
  getNetStats: () => ({
    profile: NET_PROFILES[0],
    rxQueuedBytes: 0,
    rxQueuedFrames: 0,
    rxQueueDrainMs: 0,
    txQueuedBytes: 0,
  }),
  setNetProfile: () => {},
  setPaused: () => {},
  setSessionMode: () => {},
  close: () => {},
};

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

export class RemoteSession {
  private readonly transport: SessionLink;
  /** Decodes the server's frames when they come from a recording, not from `transport`. */
  private readonly replayDecoder = new MessageDecoder();
  private readonly scrollWire: ScrollWire;
  private inputSeq = 0n;
  private viewport: { w: number; h: number; dpr: number };
  private initialRoute: string | null;
  private lastActiveTabId = 0;
  private lastSceneW = 0;
  private lastSceneH = 0;
  private lastSceneContentH = 0;
  private lastSceneClearColor = -1;
  private lastMpScrollSentY = -1;
  private lastMpScrollSentAt = 0;
  private mpScrollTimer: number | null = null;
  private pendingMpScrollY: number | null = null;
  private lastScrollSync = {
    x: Number.NaN,
    y: Number.NaN,
    mpScrollY: Number.NaN,
    viewScale: Number.NaN,
    viewOriginX: Number.NaN,
    viewOriginY: Number.NaN,
    atMs: 0,
  };
  private supportedVideoCodecs =
    MEDIA_CODEC_BIT_H264 | MEDIA_CODEC_BIT_VP8 | MEDIA_CODEC_BIT_VP9 | MEDIA_CODEC_BIT_AV1;
  private lastSentKbps = -1;
  private mediaFeedbackTimer: number | null = null;
  private connected = false;
  private sessionMode: SessionJoinMode | null = null;

  private constructor(
    private readonly renderer: BrowsishRenderer,
    private readonly host: RenderHost,
    private readonly config: RemoteSessionConfig,
    private readonly emit: RemoteViewEmit,
    /** The live session's recorder; null when replaying. */
    private readonly recorder: FlightRecorder | null,
    link: (callbacks: SessionLinkCallbacks) => SessionLink,
  ) {
    this.viewport = { w: config.viewportW, h: config.viewportH, dpr: config.dpr };
    this.initialRoute = config.initialRoute;
    this.sessionMode = readSessionModeParam(config.wsUrl);
    renderer.resize(config.viewportW, config.viewportH, config.dpr);
    renderer.setKineticStepHandler((x, y, dx, dy) => this.wheel(x, y, dx, dy));
    renderer.setFrameTickHandler((now) => this.scrollWire.tick(now));
    renderer.setWillCompositeHandler((snap) => this.emitFrameScroll(snap));
    renderer.setDrawnHandler((w, h) => this.emit({ type: "drawn", viewportW: w, viewportH: h }));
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
    this.scrollWire = new ScrollWire(renderer.scroll, (packet) => {
      this.transport.send(
        encodeScrollEvent(
          packet.seq,
          packet.scrollId,
          packet.x,
          packet.y,
          packet.deltaX,
          packet.deltaY,
          packet.predX,
          packet.predY,
        ),
      );
    });
    this.transport = link({
      onOpen: () => this.take({ kind: "link", event: { type: "open" } }),
      onClose: () => this.take({ kind: "link", event: { type: "close" } }),
      onFatalClose: (code, reason) =>
        this.take({ kind: "link", event: { type: "fatalClose", code, reason } }),
      onAsleep: () => this.take({ kind: "link", event: { type: "asleep" } }),
      onSessionConflict: (reason) =>
        this.take({ kind: "link", event: { type: "sessionConflict", reason } }),
      onSessionTakenOver: (reason) =>
        this.take({ kind: "link", event: { type: "sessionTakenOver", reason } }),
      onMessage: (frame, msg, decodeMs, bitmap) => this.receive(frame, msg, decodeMs, bitmap),
    });
    recorder?.attach({
      state: () => this.captureState(),
      settled: () => this.renderer.isSettled(),
    });
  }

  /** A live session: connects to the browser and records itself as it goes. */
  static async create(
    canvas: RenderCanvas,
    mode: RenderMode,
    forceSoftware: boolean,
    config: RemoteSessionConfig,
    emit: RemoteViewEmit,
  ): Promise<RemoteSession> {
    const recorder = new FlightRecorder(
      config.record ? { record: true, maxBytes: config.record.maxBytes } : { record: false },
    );
    const useNativeImageDecode = !forceSoftware && typeof createImageBitmap === "function";
    const useIoWorker = mode === "MainThread" && typeof Worker === "function";
    const renderer = await BrowsishRenderer.create(
      recorder,
      canvas,
      mode,
      useNativeImageDecode,
      forceSoftware,
      !useIoWorker,
    );
    return new RemoteSession(renderer, recorder, config, emit, recorder, (callbacks) => {
      if (useIoWorker) {
        try {
          return new IoWorkerTransport(
            config.wsUrl,
            config.wtUrl,
            config.wtCertHashBase64,
            config.netProfile,
            useNativeImageDecode,
            callbacks,
          );
        } catch (err) {
          console.warn("IO worker unavailable; falling back to main-thread transport:", err);
        }
      }
      return new BvsAutoTransport(
        config.wsUrl,
        config.wtUrl,
        config.wtCertHashBase64,
        config.netProfile,
        callbacks,
      );
    });
  }

  /** A session that replays a recording: it has no connection, and `host` plays time back. */
  static async replaying(
    canvas: RenderCanvas,
    host: RenderHost,
    options: { nativeImageDecode: boolean; forceSoftware: boolean },
    emit: RemoteViewEmit,
  ): Promise<RemoteSession> {
    const renderer = await BrowsishRenderer.create(
      host,
      canvas,
      "MainThread",
      options.nativeImageDecode,
      options.forceSoftware,
    );
    // A replay may be asked what painted a region (`paintersIn`).
    renderer.retainDisplayListOps();
    const config: RemoteSessionConfig = {
      wsUrl: "",
      wtUrl: null,
      wtCertHashBase64: null,
      netProfile: "direct",
      initialRoute: null,
      viewportW: Math.max(1, canvas.width),
      viewportH: Math.max(1, canvas.height),
      dpr: 1,
      clientName: "browsish-replay",
      scrollSyncIntervalMs: 0,
      record: null,
    };
    return new RemoteSession(renderer, host, config, emit, null, () => DETACHED_LINK);
  }

  /**
   * Takes an input from outside the core: a live session logs it, then applies it. False when
   * a fling had nothing to scroll.
   */
  input(input: CoreInput): boolean {
    return this.take(input);
  }

  /** A screenshot: compiles everything pending (an input, as it changes the core), then a PNG. */
  capturePng(): Uint8Array | null {
    this.take({ kind: "capture" });
    return this.renderer.snapshotPng();
  }

  /** A small RGBA copy of the latest scene as drawn now; it leaves the core as it is. */
  snapshotThumb(maxWidth: number): Thumb | null {
    return this.renderer.snapshotThumb(maxWidth);
  }

  /** The print of a frame drawn now; null before the first scene. */
  framePrint(): FramePrint | null {
    return this.renderer.framePrint();
  }

  /** A PNG of the latest scene as the core would draw it now; it leaves the core as it is. */
  snapshotPng(): Uint8Array | null {
    return this.renderer.snapshotPng();
  }

  /** What paints `rect` (CSS px of the view) in the scene shown (a replay's diagnosis). */
  paintersIn(rect: Rect): LayerPainters[] {
    return this.renderer.paintersIn(rect);
  }

  /** Compiles every display list waiting to be, as a replay's keyframe needs. */
  compilePending(): void {
    this.renderer.compilePending();
  }

  /** Waits until the video decoders have put out all they were given (a replay's keyframe). */
  drainVideo(): Promise<void> {
    return this.renderer.drainVideo();
  }

  /** The recording of the last few seconds, encoded (see recorder/recording.ts). */
  exportRecording(): RecordingExport {
    const recorder = this.recorder;
    if (!recorder) return { unavailable: "this session does not record" };
    const unavailable = recorder.unavailable;
    if (unavailable) return { unavailable };
    const stats = this.renderer.getStats();
    const recording = recorder.export({
      mode: stats.mode,
      backend: stats.backend,
      nativeImageDecode: this.renderer.usesNativeImageDecode(),
      forceSoftware: stats.backend === "Software",
      userAgent: globalThis.navigator?.userAgent ?? "",
    });
    return { bytes: encodeRecording(recording) };
  }

  captureState(): CoreState {
    return {
      viewport: { ...this.viewport },
      inputSeq: this.inputSeq,
      lastActiveTabId: this.lastActiveTabId,
      renderer: this.renderer.captureState(),
      scrollWire: this.scrollWire.captureState(),
    };
  }

  restoreState(state: CoreState): void {
    this.viewport = { ...state.viewport };
    this.inputSeq = state.inputSeq;
    this.lastActiveTabId = state.lastActiveTabId;
    this.renderer.restoreState(state.renderer);
    this.scrollWire.restoreState(state.scrollWire);
  }

  private take(
    input: CoreInput,
    decoded?: ServerMessage,
    bitmapPromise?: Promise<ImageBitmap>,
  ): boolean {
    this.recorder?.record(input, decoded);
    return this.applyInput(input, decoded, bitmapPromise);
  }

  private receive(
    frame: ArrayBuffer,
    msg: ServerMessage,
    decodeMs: number,
    bitmap?: Promise<ImageBitmap>,
  ): void {
    this.renderer.recordWireBytes(frame.byteLength, decodeMs);
    this.take({ kind: "server", frame }, msg, bitmap);
  }

  private applyInput(
    input: CoreInput,
    decoded: ServerMessage | undefined,
    bitmapPromise?: Promise<ImageBitmap>,
  ): boolean {
    switch (input.kind) {
      case "server": {
        let msg = decoded;
        if (!msg) {
          try {
            msg = this.replayDecoder.decode(input.frame);
          } catch (err) {
            console.error("Failed to decode BVS frame:", err);
            return true;
          }
        }
        this.renderer.handleMessage(msg, bitmapPromise);
        this.onServerMessage(msg);
        return true;
      }
      case "command": {
        // A recording may come from anywhere: run only commands there are.
        if (!Object.hasOwn(RemoteSession.COMMANDS, input.name)) {
          console.warn(`Ignoring unknown command ${String(input.name)}`);
          return true;
        }
        const run = RemoteSession.COMMANDS[input.name] as (s: RemoteSession, ...args: unknown[]) => void;
        run(this, ...input.args);
        return true;
      }
      case "fling":
        return this.renderer.startFling(input.x, input.y, input.vx, input.vy);
      case "capture":
        this.renderer.compilePending();
        return true;
      case "link":
        this.onLink(input.event);
        return true;
    }
  }

  /** Every viewer command, by name; the type makes the compiler check each one's arguments. */
  private static readonly COMMANDS: {
    [K in keyof RemoteViewCommands]: (s: RemoteSession, ...args: Parameters<RemoteViewCommands[K]>) => void;
  } = {
    resize: (s, w, h, dpr) => s.resize(w, h, dpr),
    navigate: (s, url) => s.navigate(url),
    navAction: (s, action) => s.navAction(action),
    setNetProfile: (s, id) => s.setNetProfile(id),
    pointer: (s, kind, button, x, y, mods) => s.pointer(kind, button, x, y, mods),
    wheel: (s, x, y, dx, dy) => s.wheel(x, y, dx, dy),
    cancelFling: (s) => s.cancelFling(),
    key: (s, kind, mods, code, key, text) => s.key(kind, mods, code, key, text),
    clipboardPaste: (s, text) => s.clipboardPaste(text),
    tabCreate: (s, url) => s.tabCreate(url),
    tabSelect: (s, tabId) => s.tabSelect(tabId),
    tabClose: (s, tabId) => s.tabClose(tabId),
    a11yAction: (s, node, action, value) => s.a11yAction(node, action, value),
    findInPage: (s, query, forward, next) => s.findInPage(query, forward, next),
    selectOption: (s, index) => s.selectOption(index),
    requestContextMenu: (s, x, y) => s.requestContextMenu(x, y),
    setViewZoom: (s, scale, ox, oy, px, py) => s.setViewZoom(scale, ox, oy, px, py),
    resetBench: (s) => s.resetBench(),
    setPaused: (s, paused) => s.setPaused(paused),
    setSessionMode: (s, mode) => s.setSessionMode(mode),
    presenceUpdate: (s, name, visible) => s.presenceUpdate(name, visible),
    setMultiplayerActive: (s, active) => s.setMultiplayerActive(active),
    setMultiplayerScroll: (s, scrollY) => s.setMultiplayerScroll(scrollY),
    sendCollabAction: (s, payloadJson) => s.sendCollabAction(payloadJson),
  };

  private onLink(event: LinkEvent): void {
    // Whether the page got what was typed last there is no telling, and what is typed while there
    // is no connection goes nowhere.
    this.renderer.typing.reset();
    this.renderer.markDirty();
    if (event.type !== "open") this.connected = false;
    switch (event.type) {
      case "open":
        this.onOpen();
        break;
      case "close":
        this.emit({ type: "status", connected: false, transport: this.transport.kind() });
        break;
      case "fatalClose":
        this.emit({ type: "fatalClose", code: event.code, reason: event.reason });
        break;
      case "asleep":
        this.emit({ type: "status", connected: false, transport: this.transport.kind() });
        this.emit({ type: "asleep" });
        break;
      case "sessionConflict":
        this.emit({ type: "sessionConflict", reason: event.reason });
        break;
      case "sessionTakenOver":
        this.emit({ type: "sessionTakenOver", reason: event.reason });
        break;
    }
  }

  private onOpen(): void {
    const { w, h, dpr } = this.viewport;
    this.transport.send(encodeClientHello(w, h, dpr, this.config.clientName));
    const kbps = this.transport.getLastMileKbps();
    this.lastSentKbps = kbps;
    this.transport.send(encodeMediaFeedback(kbps, this.supportedVideoCodecs, 0n));
  }

  private confirmConnected(): void {
    if (this.connected) return;
    this.connected = true;
    this.emit({ type: "status", connected: true, transport: this.transport.kind() });
    if (this.initialRoute) {
      this.transport.send(encodeNavigate(this.initialRoute));
      this.initialRoute = null;
    }
    if (this.sessionMode === "takeover") {
      // Once the takeover succeeded, reset back to "ask" so a later wake/reconnect after
      // another device took over prompts instead of silently stealing back.
      this.setSessionMode("ask");
    }
  }

  private onServerMessage(msg: ServerMessage): void {
    this.confirmConnected();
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
      case "PageWithheld":
        this.emit({ type: "pageWithheld", withheld: msg.withheld });
        break;
      case "CollabState":
        this.emit({ type: "collabState", tabId: msg.tabId, payloadJson: msg.payloadJson });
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
      case "SceneFrame": {
        const rawDocH = this.renderer.scroll.documentContentHeight();
        const docContentH = Math.round(rawDocH > 0 ? rawDocH : msg.viewportH);
        if (
          msg.viewportW > 0 &&
          msg.viewportH > 0 &&
          (msg.viewportW !== this.lastSceneW ||
            msg.viewportH !== this.lastSceneH ||
            docContentH !== this.lastSceneContentH ||
            msg.clearColor !== this.lastSceneClearColor)
        ) {
          this.lastSceneW = msg.viewportW;
          this.lastSceneH = msg.viewportH;
          this.lastSceneContentH = docContentH;
          this.lastSceneClearColor = msg.clearColor;
          this.emit({
            type: "sceneViewport",
            viewportW: msg.viewportW,
            viewportH: msg.viewportH,
            contentH: docContentH,
            clearColor: msg.clearColor,
          });
        }
        break;
      }
      case "MultiplayerState": {
        const selfPeer = msg.peers.find((p) => p.peerId === msg.selfPeerId);
        const selfTabId = selfPeer?.tabId ?? this.lastActiveTabId;
        let seated = 0;
        for (const p of msg.peers) {
          if (p.seat === SEAT_SPECTATOR) continue;
          if (selfTabId > 0 && p.tabId > 0 && p.tabId !== selfTabId) continue;
          seated += 1;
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

  /**
   * Emits the exact sub-pixel scroll & document-to-viewport transform being composited
   * on the current frame (only when it actually changed).
   */
  private emitFrameScroll(snap: FrameScrollSnapshot): void {
    const last = this.lastScrollSync;
    if (
      Math.abs(snap.localX - last.x) <= 0.005 &&
      Math.abs(snap.localY - last.y) <= 0.005 &&
      Math.abs(snap.mpScrollY - last.mpScrollY) <= 0.005 &&
      Math.abs(snap.viewScale - last.viewScale) <= 1e-5 &&
      Math.abs(snap.viewOriginX - last.viewOriginX) <= 0.005 &&
      Math.abs(snap.viewOriginY - last.viewOriginY) <= 0.005
    ) {
      return;
    }
    const now = this.host.now();
    if (this.config.scrollSyncIntervalMs > 0 && now - last.atMs < this.config.scrollSyncIntervalMs) {
      return;
    }
    this.lastScrollSync = {
      x: snap.localX,
      y: snap.localY,
      mpScrollY: snap.mpScrollY,
      viewScale: snap.viewScale,
      viewOriginX: snap.viewOriginX,
      viewOriginY: snap.viewOriginY,
      atMs: now,
    };
    this.emit({
      type: "scrollSync",
      localX: snap.localX,
      localY: snap.localY,
      mpScrollY: snap.mpScrollY,
      viewScale: snap.viewScale,
      viewOriginX: snap.viewOriginX,
      viewOriginY: snap.viewOriginY,
    });
  }

  private resetScrollState(): void {
    this.scrollWire.reset();
    this.renderer.cancelFling();
    this.renderer.scroll.reset();
    this.renderer.typing.reset();
    this.renderer.resetViewZoom();
    this.renderer.setMultiplayerScroll(0);
    this.lastScrollSync = {
      x: Number.NaN,
      y: Number.NaN,
      mpScrollY: Number.NaN,
      viewScale: Number.NaN,
      viewOriginX: Number.NaN,
      viewOriginY: Number.NaN,
      atMs: 0,
    };
    if (this.mpScrollTimer !== null) {
      globalThis.clearTimeout(this.mpScrollTimer);
      this.mpScrollTimer = null;
    }
    this.pendingMpScrollY = null;
    this.lastMpScrollSentY = -1;
  }

  private resize(viewportW: number, viewportH: number, dpr: number): void {
    this.viewport = { w: viewportW, h: viewportH, dpr };
    this.renderer.resize(viewportW, viewportH, dpr);
    this.transport.send(encodeViewportResize(viewportW, viewportH, dpr));
  }

  private navigate(url: string): void {
    this.transport.send(encodeNavigate(url));
  }

  private navAction(action: 0 | 1 | 2): void {
    this.transport.send(encodeNavAction(action));
  }

  private setNetProfile(profileId: string): void {
    this.transport.setNetProfile(profileId);
  }

  private pointer(kind: 0 | 1 | 2, button: number, x: number, y: number, modifiers: number): void {
    this.inputSeq += 1n;
    this.transport.send(encodePointerEvent(this.inputSeq, kind, button, x, y, modifiers));
    if (kind === POINTER_DOWN) this.renderer.typing.click(this.inputSeq);
  }

  /**
   * Scrolls locally at once (optimistic prediction), moving what Chromium will move, and tells
   * the server, coalesced.
   */
  private wheel(x: number, y: number, deltaX: number, deltaY: number): void {
    const scrollId = this.renderer.scroll.hitTest(x, y);
    if (scrollId === null) return;
    this.inputSeq += 1n;
    if (this.scrollWire.wheel(scrollId, x, y, deltaX, deltaY, this.inputSeq, this.host.now())) {
      this.renderer.noteLocalScroll(deltaY);
      this.renderer.markDirty();
    }
  }

  private cancelFling(): void {
    this.renderer.cancelFling();
  }

  private key(kind: 0 | 1, modifiers: number, code: string, key: string, text: string): void {
    this.inputSeq += 1n;
    this.transport.send(encodeKeyEvent(this.inputSeq, kind, modifiers, code, key, text));
    if (kind === KEY_DOWN && this.renderer.typing.key(this.inputSeq, modifiers, key, text)) {
      this.renderer.markDirty();
    }
  }

  private clipboardPaste(text: string): void {
    this.transport.send(encodeClipboardPaste(text));
    this.renderer.typing.paste(this.inputSeq + 1n);
  }

  private tabCreate(url: string): void {
    this.resetScrollState();
    this.transport.send(encodeTabCreate(url));
  }

  private tabSelect(tabId: number): void {
    this.resetScrollState();
    this.transport.send(encodeTabSelect(tabId));
  }

  private tabClose(tabId: number): void {
    this.transport.send(encodeTabClose(tabId));
  }

  private a11yAction(backendDomNodeId: number, action: A11yActionKind, value: string): void {
    this.transport.send(encodeA11yAction(backendDomNodeId, action, value));
  }

  private findInPage(query: string, forward: boolean, next: boolean): void {
    this.transport.send(encodeFindInPage(query, forward, next));
  }

  private selectOption(index: number): void {
    this.transport.send(encodeSelectOption(index));
  }

  private requestContextMenu(x: number, y: number): void {
    this.transport.send(encodeContextMenuRequest(x, y));
  }

  private setViewZoom(scale: number, originX: number, originY: number, panX?: number, panY?: number): void {
    if (typeof panX === "number" && typeof panY === "number") {
      this.renderer.setViewZoomState(scale, panX, panY);
    } else {
      this.renderer.setViewZoom(scale, originX, originY);
    }
  }

  private resetBench(): void {
    this.renderer.resetPeaks();
    this.recorder?.resetPeaks();
  }

  private setPaused(paused: boolean): void {
    this.transport.setPaused(paused);
  }

  private setSessionMode(mode: SessionJoinMode): void {
    this.sessionMode = mode;
    this.transport.setSessionMode(mode);
  }

  private presenceUpdate(name: string, cursorVisible: 0 | 1 | 2): void {
    if (!this.connected) return;
    this.transport.send(encodePresenceUpdate(name, cursorVisible));
  }

  private setMultiplayerActive(active: boolean): void {
    this.renderer.setMultiplayerActive(active);
  }

  private sendCollabAction(payloadJson: string): void {
    if (!this.connected) return;
    this.transport.send(encodeCollabAction(payloadJson));
  }

  private setMultiplayerScroll(scrollY: number): void {
    const clamped = Number.isFinite(scrollY) ? Math.max(0, scrollY) : 0;
    this.renderer.setMultiplayerScroll(clamped);
    if (!this.connected) return;
    const now = this.host.now();
    const jump = Math.abs(clamped - this.lastMpScrollSentY);
    if (clamped <= 0.5 || jump >= 120 || now - this.lastMpScrollSentAt >= 24) {
      if (this.mpScrollTimer !== null) {
        globalThis.clearTimeout(this.mpScrollTimer);
        this.mpScrollTimer = null;
      }
      this.pendingMpScrollY = null;
      if (Math.abs(clamped - this.lastMpScrollSentY) > 0.25) {
        this.lastMpScrollSentY = clamped;
        this.lastMpScrollSentAt = now;
        this.transport.send(encodeMultiplayerScroll(clamped));
      }
    } else {
      this.pendingMpScrollY = clamped;
      if (this.mpScrollTimer === null) {
        this.mpScrollTimer = globalThis.setTimeout(() => {
          this.mpScrollTimer = null;
          const y = this.pendingMpScrollY;
          this.pendingMpScrollY = null;
          if (y !== null && this.connected && Math.abs(y - this.lastMpScrollSentY) > 0.25) {
            this.lastMpScrollSentY = y;
            this.lastMpScrollSentAt = this.host.now();
            this.transport.send(encodeMultiplayerScroll(y));
          }
        }, 24) as unknown as number;
      }
    }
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
      recorder: this.recorder?.stats() ?? null,
    };
  }

  /** Closes the connection for good and frees the renderer. */
  dispose(): void {
    this.connected = false;
    if (this.mediaFeedbackTimer !== null) {
      clearInterval(this.mediaFeedbackTimer);
      this.mediaFeedbackTimer = null;
    }
    if (this.mpScrollTimer !== null) {
      globalThis.clearTimeout(this.mpScrollTimer);
      this.mpScrollTimer = null;
    }
    this.transport.close();
    this.scrollWire.reset();
    this.renderer.destroy();
  }
}
