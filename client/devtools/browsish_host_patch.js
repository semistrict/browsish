// Runs as a deferred ES module right after entrypoints/devtools_app/devtools_app.js,
// patching the hosted InspectorFrontendHostStub for Browsish integration:
// - openInNewTab -> opens a tab in the remote Browsish browser
// - closeWindow -> closes the docked DevTools pane
// - copyText -> mirrors clipboard writes to parent (for WKWebView/iframe reliability)
// - loadNetworkResource -> proxies http(s) fetches (e.g. source maps behind remote
//   cookies/CORS/Tailscale) through the remote Chromium tab via Browsish's server.

const bridge = window.__BROWSISH_DEVTOOLS_BRIDGE__;
const host = globalThis.InspectorFrontendHost;

if (bridge && host) {
  const origOpenInNewTab = typeof host.openInNewTab === "function"
    ? host.openInNewTab.bind(host)
    : null;
  host.openInNewTab = (url, initiatorId) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url) && bridge.isEmbedded) {
      bridge.postToParent({ type: "browsish.devtools.openTab", url });
      return;
    }
    if (origOpenInNewTab) origOpenInNewTab(url, initiatorId);
  };

  const origCloseWindow = typeof host.closeWindow === "function"
    ? host.closeWindow.bind(host)
    : null;
  host.closeWindow = () => {
    if (bridge.isEmbedded) {
      bridge.postToParent({ type: "browsish.devtools.close" });
      return;
    }
    if (origCloseWindow) origCloseWindow();
  };

  const origCopyText = typeof host.copyText === "function"
    ? host.copyText.bind(host)
    : null;
  host.copyText = (text) => {
    if (origCopyText) {
      try {
        origCopyText(text);
      } catch {
        // Parent fallback below still delivers the clipboard write.
      }
    }
    if (bridge.isEmbedded && typeof text === "string") {
      bridge.postToParent({ type: "browsish.devtools.copyText", text });
    }
  };

  const origLoadNetworkResource = typeof host.loadNetworkResource === "function"
    ? host.loadNetworkResource.bind(host)
    : null;
  host.loadNetworkResource = (url, headers, streamId, callback) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      if (origLoadNetworkResource) {
        origLoadNetworkResource(url, headers, streamId, callback);
      } else {
        callback({ statusCode: 404 });
      }
      return;
    }

    fetch(`${bridge.apiBase}/fetch${bridge.authTokenQuery || ""}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    })
      .then(async (res) => {
        if (res.status === 404 || res.status === 501) {
          if (origLoadNetworkResource) {
            origLoadNetworkResource(url, headers, streamId, callback);
            return;
          }
          callback({ statusCode: res.status });
          return;
        }
        const data = await res.json();
        const statusCode = typeof data.statusCode === "number" ? data.statusCode : res.status;
        if (typeof data.content === "string" && globalThis.InspectorFrontendAPI) {
          globalThis.InspectorFrontendAPI.streamWrite(streamId, data.content);
        }
        callback({
          statusCode,
          headers: data.headers && typeof data.headers === "object" ? data.headers : undefined,
          netError: typeof data.netError === "number" ? data.netError : undefined,
          netErrorName: typeof data.netErrorName === "string" ? data.netErrorName : undefined,
        });
      })
      .catch(() => {
        if (origLoadNetworkResource) {
          origLoadNetworkResource(url, headers, streamId, callback);
        } else {
          callback({ statusCode: 404 });
        }
      });
  };
}
