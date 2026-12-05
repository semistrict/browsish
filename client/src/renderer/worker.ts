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
} from "../bvs/codec";
import { BvsAutoTransport, type TransportKind } from "../transport/wt";
import { BrowsishRenderer } from "./engine";
import { ScrollWireCoalescer } from "./scroll";
import type { MainToWorkerMsg, WorkerToMainMsg } from "./worker-protocol";

let renderer: BrowsishRenderer | null = null;
let ws: BvsAutoTransport | null = null;
let transportKind: TransportKind = "WebSocket";
let inputSeq = 0n;
const scrollCoalescer = new ScrollWireCoalescer((ev) => {
  ws?.send(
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
let viewportW = 1280;
let viewportH = 800;
let dpr = 1;
let initialRoute: string | null = null;
let lastActiveTabId = 0;
let lastScrollSyncX = Number.NaN;
let lastScrollSyncY = Number.NaN;
let lastScrollSyncSentMs = 0;
let lastSceneViewportW = 0;
let lastSceneViewportH = 0;

function post(msg: WorkerToMainMsg, transfer?: Transferable[]): void {
  const scope = self as unknown as {
    postMessage(message: unknown, transfer?: Transferable[]): void;
  };
  if (transfer) {
    scope.postMessage(msg, transfer);
  } else {
    scope.postMessage(msg);
  }
}

function maybePostScrollSync(force = false): void {
  if (!renderer) return;
  const sc = renderer.scroll.documentScrollOffsets();
  const rx = Math.round(sc.localX);
  const ry = Math.round(sc.localY);
  if (rx === lastScrollSyncX && ry === lastScrollSyncY) return;
  const now = performance.now();
  if (!force && now - lastScrollSyncSentMs < 66) return;
  lastScrollSyncX = rx;
  lastScrollSyncY = ry;
  lastScrollSyncSentMs = now;
  post({ type: "scrollSync", localX: sc.localX, localY: sc.localY });
}

function applyWheelDelta(x: number, y: number, deltaX: number, deltaY: number): void {
  if (!renderer) return;
  const scrollId = renderer.scroll.hitTest(x, y);
  if (scrollId === null) return;
  inputSeq += 1n;
  const pred = renderer.scroll.applyLocalDelta(scrollId, deltaX, deltaY, inputSeq);
  if (pred.changed) {
    renderer.noteLocalScroll();
    renderer.markDirty();
    maybePostScrollSync(false);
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
}

self.addEventListener("message", async (ev: MessageEvent<MainToWorkerMsg>) => {
  const msg = ev.data;
  try {
    switch (msg.type) {
      case "init": {
        viewportW = msg.viewportW;
        viewportH = msg.viewportH;
        dpr = msg.dpr;
        initialRoute = msg.initialRoute;
        renderer = await BrowsishRenderer.create(msg.canvas, "OffscreenWorker", true);
        renderer.resize(viewportW, viewportH, dpr);
        renderer.setKineticStepHandler((x, y, dx, dy) => {
          applyWheelDelta(x, y, dx, dy);
        });

        ws = new BvsAutoTransport(
          msg.wsUrl,
          msg.wtUrl,
          msg.wtCertHashBase64,
          msg.initialNetProfile,
          {
            onTransportChange: (kind) => {
              transportKind = kind;
            },
            onOpen: () => {
              post({ type: "status", connected: true, transport: ws?.kind() ?? transportKind });
              ws?.send(
                encodeClientHello(
                  viewportW,
                  viewportH,
                  dpr,
                  `browsish-web-offscreen-worker#${msg.clientToken}`,
                ),
              );
              if (initialRoute) {
                ws?.send(encodeNavigate(initialRoute));
                initialRoute = null;
              }
            },
            onClose: () => {
              post({ type: "status", connected: false, transport: ws?.kind() ?? transportKind });
            },
            onFatalClose: (_code, reason) => {
              post({ type: "selfNested", reason });
            },
          onMessage: (serverMsg, byteLen, decodeMs) => {
            renderer?.recordWireBytes(byteLen, decodeMs);
            renderer?.handleMessage(serverMsg);
            if (serverMsg.kind === "PageMeta") {
              post({
                type: "pageMeta",
                url: serverMsg.url,
                title: serverMsg.title,
                cursor: serverMsg.cursor,
                canGoBack: serverMsg.canGoBack,
                canGoForward: serverMsg.canGoForward,
                isLoading: serverMsg.isLoading,
              });
            } else if (serverMsg.kind === "ClipboardCopy") {
              post({ type: "clipboardCopy", text: serverMsg.text });
            } else if (serverMsg.kind === "TabList") {
              if (serverMsg.activeTabId !== lastActiveTabId) {
                lastActiveTabId = serverMsg.activeTabId;
                renderer?.cancelFling();
                renderer?.scroll.reset();
                renderer?.resetViewZoom();
              }
              post({
                type: "tabList",
                activeTabId: serverMsg.activeTabId,
                tabs: serverMsg.tabs,
              });
            } else if (serverMsg.kind === "AccessibilityTree") {
              post({
                type: "a11yTree",
                treeSeq: serverMsg.treeSeq,
                focusedNodeId: serverMsg.focusedNodeId,
                nodes: serverMsg.nodes,
              });
            } else if (serverMsg.kind === "AudioChunk") {
              const copy = new Uint8Array(serverMsg.data);
              post(
                {
                  type: "audioChunk",
                  streamId: serverMsg.streamId,
                  codec: serverMsg.codec,
                  sampleRate: serverMsg.sampleRate,
                  channels: serverMsg.channels,
                  timestampUs: serverMsg.timestampUs,
                  data: copy,
                },
                [copy.buffer],
              );
            } else if (serverMsg.kind === "FindResult") {
              post({
                type: "findResult",
                activeMatch: serverMsg.activeMatch,
                totalMatches: serverMsg.totalMatches,
              });
            } else if (serverMsg.kind === "SelectPopup") {
              post({
                type: "selectPopup",
                rect: serverMsg.rect,
                selectedIndex: serverMsg.selectedIndex,
                options: serverMsg.options,
              });
            } else if (serverMsg.kind === "FileChooserOpened") {
              post({
                type: "fileChooserOpened",
                backendDomNodeId: serverMsg.backendDomNodeId,
                multiple: serverMsg.multiple,
              });
            } else if (serverMsg.kind === "DownloadReady") {
              post({
                type: "downloadReady",
                downloadId: serverMsg.downloadId,
                filename: serverMsg.filename,
                sizeBytes: serverMsg.sizeBytes,
              });
            } else if (serverMsg.kind === "CursorRegions") {
              post({
                type: "cursorRegions",
                scrollX: serverMsg.scrollX,
                scrollY: serverMsg.scrollY,
                regions: serverMsg.regions,
              });
            } else if (serverMsg.kind === "ContextMenu") {
              post({
                type: "contextMenu",
                x: serverMsg.x,
                y: serverMsg.y,
                linkUrl: serverMsg.linkUrl,
                selectionText: serverMsg.selectionText,
                isEditable: serverMsg.isEditable,
                canGoBack: serverMsg.canGoBack,
                canGoForward: serverMsg.canGoForward,
              });
            } else if (serverMsg.kind === "SceneFrame" && renderer) {
              if (
                serverMsg.viewportW > 0 &&
                serverMsg.viewportH > 0 &&
                (serverMsg.viewportW !== lastSceneViewportW ||
                  serverMsg.viewportH !== lastSceneViewportH)
              ) {
                lastSceneViewportW = serverMsg.viewportW;
                lastSceneViewportH = serverMsg.viewportH;
                post({
                  type: "sceneViewport",
                  viewportW: serverMsg.viewportW,
                  viewportH: serverMsg.viewportH,
                });
              }
              maybePostScrollSync(false);
            }
          },
        });

        globalThis.setInterval(() => {
          if (!renderer || !ws) return;
          const sc = renderer.scroll.primaryScrollOffsets();
          post({
            type: "stats",
            render: renderer.getStats(),
            net: ws.getNetStats(),
            localScrollY: Math.round(sc.localY),
            serverScrollY: Math.round(sc.serverY),
          });
        }, 150);
        break;
      }
      case "resize": {
        viewportW = msg.viewportW;
        viewportH = msg.viewportH;
        dpr = msg.dpr;
        renderer?.resize(viewportW, viewportH, dpr);
        ws?.send(encodeViewportResize(viewportW, viewportH, dpr));
        break;
      }
      case "navigate":
        ws?.send(encodeNavigate(msg.url));
        break;
      case "navAction":
        ws?.send(encodeNavAction(msg.action));
        break;
      case "setNetProfile":
        ws?.setNetProfile(msg.profileId);
        break;
      case "pointer":
        inputSeq += 1n;
        ws?.send(
          encodePointerEvent(inputSeq, msg.kind, msg.button, msg.x, msg.y, msg.modifiers),
        );
        break;
      case "wheel": {
        applyWheelDelta(msg.x, msg.y, msg.deltaX, msg.deltaY);
        break;
      }
      case "fling": {
        renderer?.startFling(msg.x, msg.y, msg.vx, msg.vy);
        break;
      }
      case "cancelFling": {
        renderer?.cancelFling();
        maybePostScrollSync(true);
        break;
      }
      case "key":
        inputSeq += 1n;
        ws?.send(encodeKeyEvent(inputSeq, msg.kind, msg.modifiers, msg.code, msg.key, msg.text));
        break;
      case "clipboardPaste":
        ws?.send(encodeClipboardPaste(msg.text));
        break;
      case "tabCreate":
        scrollCoalescer.reset();
        renderer?.cancelFling();
        renderer?.scroll.reset();
        renderer?.resetViewZoom();
        ws?.send(encodeTabCreate(msg.url));
        break;
      case "tabSelect":
        scrollCoalescer.reset();
        renderer?.cancelFling();
        renderer?.scroll.reset();
        renderer?.resetViewZoom();
        ws?.send(encodeTabSelect(msg.tabId));
        break;
      case "tabClose":
        ws?.send(encodeTabClose(msg.tabId));
        break;
      case "a11yAction":
        ws?.send(encodeA11yAction(msg.backendDomNodeId, msg.action, msg.value));
        break;
      case "findInPage":
        ws?.send(encodeFindInPage(msg.query, msg.forward, msg.next));
        break;
      case "selectOption":
        ws?.send(encodeSelectOption(msg.index));
        break;
      case "contextMenuRequest":
        ws?.send(encodeContextMenuRequest(msg.x, msg.y));
        break;
      case "resetBench":
        renderer?.resetPeaks();
        break;
      case "setPaused":
        ws?.setPaused(msg.paused);
        break;
      case "setViewZoom": {
        if (!renderer) break;
        if (typeof msg.panX === "number" && typeof msg.panY === "number") {
          renderer.setViewZoomState(msg.scale, msg.panX, msg.panY);
        } else {
          renderer.setViewZoom(msg.scale, msg.originX, msg.originY);
        }
        break;
      }
      case "capturePng": {
        const png = renderer?.capturePng() ?? null;
        if (png) {
          post({ type: "pngCaptured", reqId: msg.reqId, png }, [png.buffer]);
        } else {
          post({ type: "pngCaptured", reqId: msg.reqId, png: null });
        }
        break;
      }
    }
  } catch (err) {
    post({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
});
