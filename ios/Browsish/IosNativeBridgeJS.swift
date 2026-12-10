import Foundation

/// Injected at document-start into the iOS `WKWebView` so `client/src/remote_view.ts` routes
/// BVS rendering to the native Rust + Skia Metal layer while keeping 100% of chrome in the web app.
let iosNativeBridgeJS: String = #"""
(() => {
  if (window.__BROWSISH_NATIVE__) return;
  const viewListeners = new Map();

  function post(payload) {
    try {
      window.webkit.messageHandlers.browsish.postMessage(JSON.stringify(payload));
    } catch (e) {
      console.error("[browsish-native-ios] postMessage failed:", e);
    }
  }

  window.__BROWSISH_NATIVE__ = {
    version: "0.2.0",
    platform: "ios-metal",

    createView(viewId, config) {
      post({ type: "view.create", viewId, config });
    },
    setViewRect(viewId, rect) {
      post({
        type: "view.rect",
        viewId,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        visible: !!rect.visible
      });
    },
    command(viewId, name, args) {
      post({ type: "view.cmd", viewId, name, args });
    },
    fling(viewId, x, y, vx, vy) {
      post({ type: "view.fling", viewId, x, y, vx, vy });
    },
    disposeView(viewId) {
      viewListeners.delete(viewId);
      post({ type: "view.dispose", viewId });
    },
    onViewEvent(viewId, cb) {
      viewListeners.set(viewId, cb);
      return () => {
        if (viewListeners.get(viewId) === cb) viewListeners.delete(viewId);
      };
    },

    requestPaste() {
      post({ type: "clipboard.paste" });
    },
    writeClipboard(text) {
      post({ type: "clipboard.write", text: String(text ?? "") });
    },
    openExternal(url) {
      post({ type: "app.openExternal", url: String(url ?? "") });
    },
    focusApp() {
      post({ type: "app.focus" });
    },
    revealDownload(path) {
      post({ type: "download.reveal", path: String(path ?? "") });
    },

    _handleNativePaste(text) {
      if (typeof text !== "string" || !text.length) return;
      const el = document.activeElement;
      const isTextInput =
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement &&
          !["checkbox", "radio", "button", "submit", "reset", "file", "range", "color"].includes(
            (el.type || "text").toLowerCase(),
          ));
      if (isTextInput && !el.readOnly && !el.disabled && el.id !== "mobile-kbd") {
        const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
        const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
        el.setRangeText(text, start, end, "end");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }
      if (el instanceof HTMLElement && el.isContentEditable) {
        document.execCommand("insertText", false, text);
        return;
      }
      post({ type: "clipboard.pasteToActiveView", text });
    },

    _handleNativeEdit(action) {
      const el = document.activeElement;
      const isTextInput =
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement &&
          !["checkbox", "radio", "button", "submit", "reset", "file", "range", "color"].includes(
            (el.type || "text").toLowerCase(),
          ));
      const isLocalEditable =
        (isTextInput && !el.disabled && el.id !== "mobile-kbd") ||
        (el instanceof HTMLElement && el.isContentEditable);
      if (isLocalEditable) {
        if (action === "selectAll" && isTextInput) {
          el.select();
          return;
        }
        document.execCommand(action);
        return;
      }
      post({ type: "edit.forwardToActiveView", action });
    },

    _dispatchViewEvent(viewId, ev) {
      const cb = viewListeners.get(viewId);
      if (cb) {
        try {
          cb(ev);
        } catch (e) {
          console.error("[browsish-native-ios] view listener error:", e);
        }
      }
    }
  };

  function installIosShellHints() {
    document.documentElement.classList.add("browsish-native-ios");
    const hudEl = document.getElementById("hud");
    if (hudEl && /canvaskit/i.test(hudEl.textContent || "")) {
      hudEl.textContent = "connecting Metal…";
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", installIosShellHints, { once: true });
  } else {
    installIosShellHints();
  }
})();
"""#
