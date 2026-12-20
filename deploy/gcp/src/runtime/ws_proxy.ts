// Full-duplex WebSocket proxy for Cloud Run -> GCE browser VMs (ports 4747 and 4749).
// Preserves Cloudflare Worker WebSocket guardrails:
// - Read-only mode drops non-ClientHello binary frames
// - OwnerSessionTracker conflict/takeover/share for same-user multi-device sessions
// - RwViewportTracker shared viewport envelope & self-nesting shrink cascade guard
// - Keyboard event shim (`shimKeyEvent`)
// - Clean `4011 browsish:asleep` close on idle/manual sleep

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { AccessMode } from "@browsish/control-plane/capability_link";
import { shimKeyEvent } from "@browsish/control-plane/key_event_shim";
import {
  OwnerSessionTracker,
  parseSessionJoinMode,
  sanitizeViewerId,
  WS_CLOSE_SESSION_CONFLICT,
  WS_CLOSE_SESSION_TAKEN_OVER,
  WS_CLOSE_SESSION_TAKEN_OVER_REASON,
} from "@browsish/control-plane/session_guard";
import {
  encodeViewportResizeFrame,
  parseViewportFrame,
  RwViewportTracker,
  WS_CLOSE_SELF_NESTED,
  WS_CLOSE_SELF_NESTED_REASON,
} from "@browsish/control-plane/viewport_guard";
import {
  BROWSISH_EXIT_NODE_PORT,
  BROWSISH_PORT,
  type GcpInstanceManager,
} from "./instance_manager.ts";
import type { GceVmRecord } from "../db/store.ts";

const BVS_MSG_CLIENT_HELLO = 0x80;
const BVS_MSG_VIEWPORT_RESIZE = 0x81;

function rawDataToBytes(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return Buffer.from(String(data));
}

function sendBytes(ws: WebSocket, data: RawData | Uint8Array, isBinary: boolean): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(data, { binary: isBinary });
  }
}

function isBvsClientHello(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x56 && bytes[1] === 0x42 && bytes[3] === BVS_MSG_CLIENT_HELLO;
}

interface InstanceSocketState {
  sockets: Set<WebSocket>;
  rwViewports: RwViewportTracker<WebSocket>;
  ownerSessions: OwnerSessionTracker<{ client: WebSocket; upstream: WebSocket }>;
}

export class GcpWebSocketProxy {
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly instances: GcpInstanceManager;
  private readonly perInstance = new Map<string, InstanceSocketState>();

  constructor(instances: GcpInstanceManager) {
    this.instances = instances;
    this.instances.onCloseInstanceSockets((instanceId, code, reason) => {
      this.closeAllForInstance(instanceId, code, reason);
    });
  }

  private stateOf(instanceId: string): InstanceSocketState {
    let st = this.perInstance.get(instanceId);
    if (!st) {
      st = {
        sockets: new Set(),
        rwViewports: new RwViewportTracker<WebSocket>(),
        ownerSessions: new OwnerSessionTracker<{ client: WebSocket; upstream: WebSocket }>(),
      };
      this.perInstance.set(instanceId, st);
    }
    return st;
  }

  closeAllForInstance(instanceId: string, code: number, reason: string): void {
    const st = this.perInstance.get(instanceId);
    if (!st) return;
    for (const sock of st.sockets) {
      try {
        sock.close(code, reason);
      } catch {
        // ignore
      }
    }
    st.sockets.clear();
  }

  closeAll(): void {
    for (const instanceId of this.perInstance.keys()) {
      this.closeAllForInstance(instanceId, 1001, "server_shutdown");
    }
  }

  rejectUpgrade(socket: Duplex, status: number, message: string): void {
    try {
      socket.write(
        `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
      );
    } catch {
      // ignore
    }
    socket.destroy();
  }

  proxyToVm(params: {
    req: IncomingMessage;
    socket: Duplex;
    head: Buffer;
    vm: GceVmRecord;
    instanceId: string;
    innerPath: string;
    search: string;
    mode: AccessMode;
    tabId: number | null;
    site: string | null;
    ownerSub: string | null;
    isExitNode?: boolean;
  }): void {
    const {
      req,
      socket,
      head,
      vm,
      instanceId,
      innerPath,
      search,
      mode,
      tabId,
      site,
      ownerSub,
      isExitNode,
    } = params;

    if (!vm.internalIp) {
      this.rejectUpgrade(socket, 503, "Browser VM has no internal IP");
      return;
    }

    const port = isExitNode ? BROWSISH_EXIT_NODE_PORT : BROWSISH_PORT;
    const targetPath = isExitNode ? "/ws" : innerPath;
    const upstreamUrl = `ws://${vm.internalIp}:${port}${targetPath}${search}`;
    const isBvsStream = !isExitNode && innerPath === "/ws";
    const isWholeBrowserRw = isBvsStream && mode === "rw" && tabId === null;

    const url = new URL(req.url || "/", "http://localhost");
    const joinMode = parseSessionJoinMode(url.searchParams.get("session") ?? url.searchParams.get("session_mode"));
    const viewerId = sanitizeViewerId(url.searchParams.get("viewer") ?? url.searchParams.get("viewer_id"));

    const upstreamHeaders: Record<string, string> = {};
    if (tabId !== null) upstreamHeaders["x-browsish-tab"] = String(tabId);
    if (site) upstreamHeaders["x-browsish-site"] = site;
    if (mode === "r") upstreamHeaders["x-browsish-readonly"] = "1";

    this.wss.handleUpgrade(req, socket, head, (clientWs) => {
      const st = this.stateOf(instanceId);
      st.sockets.add(clientWs);

      const upstreamWs = new WebSocket(upstreamUrl, { headers: upstreamHeaders });
      const pendingToUpstream: Array<{ data: RawData | Uint8Array; isBinary: boolean }> = [];
      let ownerSessionId: number | null = null;
      let viewportClientId: number | null = null;
      let isClientHelloDone = false;

      if (isWholeBrowserRw) {
        viewportClientId = st.rwViewports.register(upstreamWs);
        if (ownerSub) {
          const admit = st.ownerSessions.admit({
            viewerId,
            viewerSub: ownerSub,
            mode: joinMode,
            handle: { client: clientWs, upstream: upstreamWs },
          });
          if (!admit.admitted) {
            st.sockets.delete(clientWs);
            st.rwViewports.unregister(viewportClientId);
            upstreamWs.terminate();
            clientWs.close(WS_CLOSE_SESSION_CONFLICT, admit.conflict.reason);
            return;
          }
          ownerSessionId = admit.id;
          for (const prev of admit.replaced) {
            try {
              prev.client.close(1000, "replaced");
              prev.upstream.close();
            } catch {
              // ignore
            }
          }
          for (const evicted of admit.takenOver) {
            try {
              evicted.client.close(WS_CLOSE_SESSION_TAKEN_OVER, WS_CLOSE_SESSION_TAKEN_OVER_REASON);
              evicted.upstream.close();
            } catch {
              // ignore
            }
          }
        }
      }

      const forwardToUpstream = (data: RawData | Uint8Array, isBinary: boolean) => {
        if (upstreamWs.readyState === WebSocket.OPEN) {
          sendBytes(upstreamWs, data, isBinary);
        } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
          pendingToUpstream.push({ data, isBinary });
        }
      };

      upstreamWs.on("open", () => {
        while (pendingToUpstream.length > 0) {
          const item = pendingToUpstream.shift()!;
          sendBytes(upstreamWs, item.data, item.isBinary);
        }
      });

      upstreamWs.on("message", (data, isBinary) => {
        sendBytes(clientWs, data, isBinary);
      });

      clientWs.on("message", (data, isBinary) => {
        if (!isBvsStream) {
          void this.instances.touchActivity(instanceId, false);
          forwardToUpstream(data, isBinary);
          return;
        }

        const bytes = rawDataToBytes(data);
        if (bytes.byteLength === 0) return;

        // Read-only sessions may only send ClientHello (0x80); drop all input/resize frames.
        if (mode === "r") {
          if (!isBvsClientHello(bytes) || isClientHelloDone) {
            return;
          }
          isClientHelloDone = true;
          forwardToUpstream(bytes, true);
          return;
        }

        // Keyboard shim + viewport envelope tracking for RW viewers.
        const shimmed = shimKeyEvent(bytes) ?? bytes;
        const vp = parseViewportFrame(shimmed);
        if (vp && isWholeBrowserRw && viewportClientId !== null) {
          const outcome = st.rwViewports.recordViewport(viewportClientId, vp);
          if (outcome.selfNestedLoop) {
            clientWs.close(WS_CLOSE_SELF_NESTED, WS_CLOSE_SELF_NESTED_REASON);
            if (outcome.restoreTarget) {
              sendBytes(outcome.restoreTarget.handle, encodeViewportResizeFrame(outcome.restoreTarget.vp), true);
            }
            return;
          }
          if (ownerSessionId !== null) {
            st.ownerSessions.updateViewport(ownerSessionId, vp);
          }
          const envelope = st.rwViewports.envelopeViewport() ?? vp;
          const explicitResize = shimmed.byteLength >= 4 && shimmed[3] === BVS_MSG_VIEWPORT_RESIZE;
          void this.instances.recordViewportState(instanceId, envelope, explicitResize);
          if (envelope.w !== vp.w || envelope.h !== vp.h) {
            forwardToUpstream(encodeViewportResizeFrame(envelope), true);
            return;
          }
        }

        const isInput = !isBvsClientHello(shimmed);
        void this.instances.touchActivity(instanceId, isInput);
        forwardToUpstream(shimmed, isBinary);
      });

      const cleanup = () => {
        st.sockets.delete(clientWs);
        if (ownerSessionId !== null) {
          st.ownerSessions.unregister(ownerSessionId);
          ownerSessionId = null;
        }
        if (viewportClientId !== null) {
          const restore = st.rwViewports.unregister(viewportClientId);
          viewportClientId = null;
          if (restore) {
            sendBytes(restore.handle, encodeViewportResizeFrame(restore.vp), true);
          }
        }
      };

      clientWs.on("close", () => {
        cleanup();
        if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
          upstreamWs.close();
        }
      });

      upstreamWs.on("close", (code, reason) => {
        cleanup();
        if (clientWs.readyState === WebSocket.OPEN) {
          const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
          clientWs.close(safeCode, reason.toString("utf8").slice(0, 120));
        }
      });

      upstreamWs.on("error", () => {
        cleanup();
        upstreamWs.terminate();
      });

      clientWs.on("error", () => {
        cleanup();
        if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
          upstreamWs.close();
        }
      });
    });
  }
}
