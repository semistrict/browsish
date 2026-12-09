// Browsish bridge loaded inside hosted Chrome DevTools (devtools_app.html)
// BEFORE entrypoints/devtools_app/devtools_app.js runs.
//
// Responsibilities:
// 1. Default DevTools to dark theme on first open to match Browsish's UI.
// 2. Wrap the DevTools CDP WebSocket to:
//    - Report connection status to the parent Browsish frame.
//    - Hide Browsish's internal "browsish" isolated execution world from the
//      Console context dropdown.
//    - Support right-click "Inspect" at (x, y) by querying the server's
//      /devtools/node-at endpoint and delivering a synthetic
//      Overlay.inspectNodeRequested event once Overlay.enable completes.
// 3. Forward toggle shortcuts (Alt+I, and Cmd/Ctrl+Opt/Shift+I / F12 in
//    desktop/standalone) to the parent frame so closing DevTools works even
//    when focus is inside the DevTools iframe.
(() => {
  if (window.__BROWSISH_DEVTOOLS_BRIDGE__) return;

  const params = new URLSearchParams(window.location.search);
  const tabIdParam = params.get("browsishTab");
  const isEmbedded = window.parent && window.parent !== window;
  const isNativeDesktop = params.get("browsishNative") === "1";

  // Match Browsish's dark UI on first launch without overriding a user choice.
  try {
    if (window.localStorage && window.localStorage.getItem("ui-theme") === null) {
      window.localStorage.setItem("ui-theme", '"dark"');
    }
  } catch {
    // Storage may be unavailable in restricted contexts.
  }

  function resolveApiBase() {
    // Current page is `<basePath>devtools/devtools_app.html?...`
    // Target endpoints live at `<basePath>api/tabs/<tabId>/devtools/...`
    // or `<basePath>api/devtools/...`.
    const path = window.location.pathname;
    const idx = path.lastIndexOf("/devtools/");
    const basePath = idx >= 0 ? path.slice(0, idx + 1) : "/";
    if (tabIdParam && /^\d+$/.test(tabIdParam)) {
      return `${basePath}api/tabs/${tabIdParam}/devtools`;
    }
    return `${basePath}api/devtools`;
  }

  const apiBase = resolveApiBase();
  const wsParamRaw = params.get("wss") || params.get("ws") || "";
  let authTokenQuery = "";
  const qIdx = wsParamRaw.indexOf("?");
  if (qIdx !== -1) {
    const wsToken = new URLSearchParams(wsParamRaw.slice(qIdx + 1)).get("token");
    if (wsToken) {
      authTokenQuery = `?token=${encodeURIComponent(wsToken)}`;
    }
  }

  function postToParent(payload) {
    if (!isEmbedded) return;
    try {
      window.parent.postMessage(payload, window.location.origin);
    } catch {
      // Ignore postMessage failures when parent is navigating/closing.
    }
  }

  function shouldFilterEvent(raw) {
    if (typeof raw !== "string" || raw.indexOf('"browsish"') === -1) return false;
    try {
      const msg = JSON.parse(raw);
      if (msg && msg.method === "Runtime.executionContextCreated") {
        const ctx = msg.params && msg.params.context;
        if (ctx && ctx.name === "browsish" && ctx.auxData && ctx.auxData.isDefault === false) {
          return true;
        }
      }
    } catch {
      // Non-JSON or unexpected payload: pass through untouched.
    }
    return false;
  }

  function isCdpSocketUrl(urlStr) {
    return /\/api\/(?:tabs\/\d+\/)?(?:devtools|cdp)(?:\?|$)/.test(urlStr);
  }

  let activeSocket = null;
  let activeMessageListeners = new Set();
  let overlayReady = false;
  let domDocumentReady = false;
  let overlaySessionId = undefined;
  let overlayEnableIds = new Map();
  let domGetDocIds = new Set();
  let pendingInspect = null;
  let pendingInspectTimer = 0;

  const initialX = params.get("inspectX");
  const initialY = params.get("inspectY");
  if (initialX !== null && initialY !== null) {
    const x = Number(initialX);
    const y = Number(initialY);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      pendingInspect = { x, y };
    }
  }

  function deliverSyntheticCdpEvent(payload) {
    const sock = activeSocket;
    if (!sock || sock.readyState !== WebSocket.OPEN) return false;
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    const event = new MessageEvent("message", { data });
    if (typeof sock.onmessage === "function") {
      try {
        sock.onmessage.call(sock, event);
      } catch (err) {
        console.error("[browsish-devtools] synthetic onmessage failed:", err);
      }
    }
    for (const fn of activeMessageListeners) {
      try {
        fn.call(sock, event);
      } catch (err) {
        console.error("[browsish-devtools] synthetic listener failed:", err);
      }
    }
    return true;
  }

  async function inspectAtPoint(x, y) {
    try {
      const res = await fetch(`${apiBase}/node-at${authTokenQuery}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ x, y }),
      });
      if (!res.ok) return;
      const body = await res.json();
      const backendNodeId = body && typeof body.backendNodeId === "number" ? body.backendNodeId : 0;
      if (backendNodeId > 0) {
        const evt = {
          method: "Overlay.inspectNodeRequested",
          params: { backendNodeId },
        };
        if (overlaySessionId) {
          evt.sessionId = overlaySessionId;
        }
        deliverSyntheticCdpEvent(evt);
      }
    } catch (err) {
      console.warn("[browsish-devtools] node-at lookup failed:", err);
    }
  }

  function schedulePendingInspect(delayMs) {
    if (!pendingInspect || !overlayReady || !activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
      return;
    }
    if (pendingInspectTimer) clearTimeout(pendingInspectTimer);
    pendingInspectTimer = setTimeout(() => {
      pendingInspectTimer = 0;
      if (!pendingInspect || !overlayReady || !activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
        return;
      }
      const target = pendingInspect;
      pendingInspect = null;
      void inspectAtPoint(target.x, target.y);
    }, delayMs);
  }

  const NativeWebSocket = window.WebSocket;
  class BrowsishDevToolsWebSocket extends NativeWebSocket {
    constructor(url, protocols) {
      const urlStr = String(url);
      if (protocols !== undefined) {
        super(url, protocols);
      } else {
        super(url);
      }
      if (!isCdpSocketUrl(urlStr)) return;

      activeSocket = this;
      activeMessageListeners = new Set();
      overlayReady = false;
      domDocumentReady = false;
      overlaySessionId = undefined;
      overlayEnableIds = new Map();
      domGetDocIds = new Set();
      postToParent({
        type: "browsish.devtools.status",
        status: "connecting",
        tabId: tabIdParam ? Number(tabIdParam) : null,
      });

      this.addEventListener("open", () => {
        postToParent({
          type: "browsish.devtools.status",
          status: "open",
          tabId: tabIdParam ? Number(tabIdParam) : null,
        });
      });
      this.addEventListener("close", (ev) => {
        if (activeSocket === this) {
          activeSocket = null;
          overlayReady = false;
          domDocumentReady = false;
        }
        postToParent({
          type: "browsish.devtools.status",
          status: "closed",
          code: ev.code,
          reason: ev.reason,
          tabId: tabIdParam ? Number(tabIdParam) : null,
        });
      });

      const origSend = this.send.bind(this);
      this.send = (data) => {
        if (
          typeof data === "string" &&
          (data.indexOf("Overlay.enable") !== -1 || data.indexOf("DOM.getDocument") !== -1)
        ) {
          try {
            const parsed = JSON.parse(data);
            if (parsed && parsed.id !== undefined) {
              if (parsed.method === "Overlay.enable") {
                overlayEnableIds.set(parsed.id, parsed.sessionId);
              } else if (parsed.method === "DOM.getDocument") {
                domGetDocIds.add(parsed.id);
              }
            }
          } catch {
            // Ignore malformed JSON.
          }
        }
        return origSend(data);
      };

      const origAddEventListener = this.addEventListener.bind(this);
      const origRemoveEventListener = this.removeEventListener.bind(this);
      const wrappedMap = new WeakMap();

      const inspectInbound = (ev) => {
        if (typeof ev.data !== "string") return false;
        if (shouldFilterEvent(ev.data)) return true;
        if ((overlayEnableIds.size > 0 || domGetDocIds.size > 0) && ev.data.indexOf('"id"') !== -1) {
          try {
            const parsed = JSON.parse(ev.data);
            if (parsed && parsed.id !== undefined) {
              if (overlayEnableIds.has(parsed.id)) {
                overlaySessionId = overlayEnableIds.get(parsed.id);
                overlayEnableIds.delete(parsed.id);
                overlayReady = true;
                // Wait for DOM.getDocument if not done yet (with a fallback timeout
                // in case the panel isn't Elements) so ElementsPanel's initial <body>
                // selection never overwrites our right-click Inspect target.
                schedulePendingInspect(domDocumentReady ? 120 : 600);
              } else if (domGetDocIds.delete(parsed.id)) {
                domDocumentReady = true;
                if (overlayReady) {
                  schedulePendingInspect(120);
                }
              }
            }
          } catch {
            // Ignore parse errors.
          }
        }
        return false;
      };

      let userOnMessage = null;
      const descriptor = Object.getOwnPropertyDescriptor(NativeWebSocket.prototype, "onmessage");
      Object.defineProperty(this, "onmessage", {
        configurable: true,
        enumerable: true,
        get() {
          return userOnMessage;
        },
        set(fn) {
          userOnMessage = typeof fn === "function" ? fn : null;
          const wrapped = userOnMessage
            ? (ev) => {
                if (inspectInbound(ev)) return;
                userOnMessage.call(this, ev);
              }
            : null;
          if (descriptor && descriptor.set) {
            descriptor.set.call(this, wrapped);
          }
        },
      });

      this.addEventListener = (type, listener, options) => {
        if (type === "message" && typeof listener === "function") {
          const wrapped = (ev) => {
            if (inspectInbound(ev)) return;
            listener.call(this, ev);
          };
          wrappedMap.set(listener, wrapped);
          activeMessageListeners.add(listener);
          return origAddEventListener(type, wrapped, options);
        }
        return origAddEventListener(type, listener, options);
      };

      this.removeEventListener = (type, listener, options) => {
        if (type === "message" && typeof listener === "function") {
          activeMessageListeners.delete(listener);
          const wrapped = wrappedMap.get(listener) || listener;
          return origRemoveEventListener(type, wrapped, options);
        }
        return origRemoveEventListener(type, listener, options);
      };
    }
  }

  window.WebSocket = BrowsishDevToolsWebSocket;

  window.addEventListener("message", (ev) => {
    if (ev.origin !== window.location.origin) return;
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "browsish.devtools.inspectAt") {
      const x = Number(msg.x);
      const y = Number(msg.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        if (overlayReady && activeSocket && activeSocket.readyState === WebSocket.OPEN) {
          void inspectAtPoint(x, y);
        } else {
          pendingInspect = { x, y };
        }
      }
    }
  });

  window.addEventListener(
    "keydown",
    (e) => {
      if (!isEmbedded) return;
      const accel = e.metaKey || e.ctrlKey;
      if (e.altKey && !accel && !e.shiftKey && e.code === "KeyI") {
        e.preventDefault();
        e.stopPropagation();
        postToParent({ type: "browsish.devtools.toggle" });
        return;
      }
      if (isNativeDesktop) {
        const isDevToolsChord =
          e.key === "F12" ||
          (e.metaKey && e.altKey && !e.ctrlKey && e.code === "KeyI") ||
          (e.ctrlKey && e.shiftKey && !e.metaKey && e.code === "KeyI");
        if (isDevToolsChord) {
          e.preventDefault();
          e.stopPropagation();
          postToParent({ type: "browsish.devtools.toggle" });
        }
      }
    },
    true,
  );

  window.__BROWSISH_DEVTOOLS_BRIDGE__ = {
    apiBase,
    authTokenQuery,
    isEmbedded,
    postToParent,
  };
})();
