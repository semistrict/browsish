// Browsish WebAuthn proxy extension (MV3).
// Attaches chrome.webAuthenticationProxy ONLY while the local Browsish desktop
// app is connected over native messaging host `com.semistrict.browsish.webauthn`.
// Detaches cleanly whenever no desktop app is connected so standard browser
// behavior is preserved.

const HOST_NAME = "com.semistrict.browsish.webauthn";
const RECONNECT_ALARM = "browsish-webauthn-reconnect";

let port = null;
let attached = false;
let reconnectTimer = null;
// Map<requestId, "create" | "get" | "isUvpaa">
const pending = new Map();

function safeDetach() {
  if (!attached || !chrome.webAuthenticationProxy) return;
  attached = false;
  try {
    chrome.webAuthenticationProxy.detach(() => {
      void chrome.runtime.lastError;
    });
  } catch {
    // ignore
  }
}

function safeAttach() {
  if (attached || !chrome.webAuthenticationProxy) return;
  try {
    chrome.webAuthenticationProxy.attach(() => {
      if (chrome.runtime.lastError) {
        console.warn("[browsish-webauthn] attach failed:", chrome.runtime.lastError.message);
        attached = false;
        return;
      }
      attached = true;
    });
  } catch (err) {
    console.warn("[browsish-webauthn] attach threw:", err);
    attached = false;
  }
}

function abortAllPending(message) {
  for (const [requestId, kind] of pending.entries()) {
    try {
      if (kind === "isUvpaa") {
        chrome.webAuthenticationProxy.completeIsUvpaaRequest({
          requestId,
          isUvpaa: false,
        });
      } else if (kind === "create") {
        chrome.webAuthenticationProxy.completeCreateRequest({
          requestId,
          error: { name: "AbortError", message },
        });
      } else if (kind === "get") {
        chrome.webAuthenticationProxy.completeGetRequest({
          requestId,
          error: { name: "AbortError", message },
        });
      }
    } catch {
      // ignore
    }
  }
  pending.clear();
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureConnected();
  }, 5000);
}

function handleHostMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  switch (msg.type) {
    case "ready": {
      if (msg.webauthnReady) {
        safeAttach();
      } else {
        safeDetach();
      }
      break;
    }
    case "isUvpaaResult": {
      pending.delete(msg.requestId);
      chrome.webAuthenticationProxy.completeIsUvpaaRequest({
        requestId: msg.requestId,
        isUvpaa: Boolean(msg.isUvpaa),
      });
      break;
    }
    case "createResult": {
      pending.delete(msg.requestId);
      if (msg.error) {
        chrome.webAuthenticationProxy.completeCreateRequest({
          requestId: msg.requestId,
          error: {
            name: String(msg.error.name || "NotAllowedError"),
            message: String(msg.error.message || "Passkey registration failed"),
          },
        });
      } else {
        chrome.webAuthenticationProxy.completeCreateRequest({
          requestId: msg.requestId,
          responseJson: String(msg.responseJson || ""),
        });
      }
      break;
    }
    case "getResult": {
      pending.delete(msg.requestId);
      if (msg.error) {
        chrome.webAuthenticationProxy.completeGetRequest({
          requestId: msg.requestId,
          error: {
            name: String(msg.error.name || "NotAllowedError"),
            message: String(msg.error.message || "Passkey authentication failed"),
          },
        });
      } else {
        chrome.webAuthenticationProxy.completeGetRequest({
          requestId: msg.requestId,
          responseJson: String(msg.responseJson || ""),
        });
      }
      break;
    }
    default:
      break;
  }
}

function ensureConnected() {
  if (port) return;
  if (!chrome.runtime || typeof chrome.runtime.connectNative !== "function") return;
  try {
    const nextPort = chrome.runtime.connectNative(HOST_NAME);
    port = nextPort;
    nextPort.onMessage.addListener((msg) => {
      if (port !== nextPort) return;
      handleHostMessage(msg);
    });
    nextPort.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port === nextPort) {
        port = null;
      }
      abortAllPending("Browsish desktop disconnected");
      safeDetach();
      scheduleReconnect();
    });
    nextPort.postMessage({ type: "hello", version: 1 });
  } catch {
    port = null;
    safeDetach();
    scheduleReconnect();
  }
}

if (chrome.webAuthenticationProxy) {
  chrome.webAuthenticationProxy.onIsUvpaaRequest.addListener((req) => {
    if (!port) {
      chrome.webAuthenticationProxy.completeIsUvpaaRequest({
        requestId: req.requestId,
        isUvpaa: false,
      });
      return;
    }
    pending.set(req.requestId, "isUvpaa");
    port.postMessage({ type: "isUvpaa", requestId: req.requestId });
  });

  chrome.webAuthenticationProxy.onCreateRequest.addListener((req) => {
    if (!port) {
      chrome.webAuthenticationProxy.completeCreateRequest({
        requestId: req.requestId,
        error: { name: "NotAllowedError", message: "Browsish desktop is not connected" },
      });
      return;
    }
    pending.set(req.requestId, "create");
    port.postMessage({
      type: "create",
      requestId: req.requestId,
      requestDetailsJson: req.requestDetailsJson,
    });
  });

  chrome.webAuthenticationProxy.onGetRequest.addListener((req) => {
    if (!port) {
      chrome.webAuthenticationProxy.completeGetRequest({
        requestId: req.requestId,
        error: { name: "NotAllowedError", message: "Browsish desktop is not connected" },
      });
      return;
    }
    pending.set(req.requestId, "get");
    port.postMessage({
      type: "get",
      requestId: req.requestId,
      requestDetailsJson: req.requestDetailsJson,
    });
  });

  chrome.webAuthenticationProxy.onRequestCanceled.addListener((requestId) => {
    pending.delete(requestId);
    if (port) {
      port.postMessage({ type: "cancel", requestId });
    }
  });
}

if (chrome.alarms) {
  chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === RECONNECT_ALARM) {
      ensureConnected();
    }
  });
}

chrome.runtime.onStartup.addListener(() => ensureConnected());
chrome.runtime.onInstalled.addListener(() => ensureConnected());
ensureConnected();
