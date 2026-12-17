import Foundation
import WebKit

/// Content worlds used in browsing tabs.
@MainActor
enum ContentWorlds {
    /// The browser's own helpers (favicon discovery, subframe registration), apart from the agent's world.
    static let browser = WKContentWorld.defaultClient
}

/// Subframe lifecycle events sent from `ContentWorlds.browser`.
enum SubframeEvent {
    case ready(key: String, frameInfo: WKFrameInfo)
    case hide(key: String)
}

/// Receives subframe registration messages from `ContentWorlds.browser` without exposing any
/// bridge to page scripts.
@MainActor
private final class SubframeMessageHandler: NSObject, WKScriptMessageHandler {
    var onEvent: ((WKWebView, SubframeEvent) -> Void)?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let webView = message.webView, !message.frameInfo.isMainFrame else { return }
        guard let body = message.body as? [String: Any],
              let type = body["type"] as? String,
              let key = body["key"] as? String, !key.isEmpty
        else { return }
        switch type {
        case "ready":
            onEvent?(webView, .ready(key: key, frameInfo: message.frameInfo))
        case "hide":
            onEvent?(webView, .hide(key: key))
        default:
            break
        }
    }
}

/// The configuration every browsing tab starts from. All tabs share one user
/// content controller (WebKit hands the opener's configuration to tabs opened
/// via `window.open`), which carries nothing that reaches the bridge.
@MainActor
final class BrowsingConfiguration {
    private static let frameHandlerName = "loopinFrames"
    private static let frameAnnouncementScript = """
        (() => {
          if (window === window.top) return;
          const key = Math.random().toString(36).slice(2) + "-" + Date.now().toString(36);
          const post = (type) => {
            try { window.webkit?.messageHandlers?.loopinFrames?.postMessage({ type, key }); } catch {}
          };
          post("ready");
          window.addEventListener("pageshow", () => post("ready"));
          window.addEventListener("pagehide", () => post("hide"));
        })();
        """

    let userContentController = WKUserContentController()
    private let subframeHandler = SubframeMessageHandler()

    /// Invoked whenever a subframe in any browsing tab registers or hides itself.
    var onSubframeEvent: ((WKWebView, SubframeEvent) -> Void)? {
        get { subframeHandler.onEvent }
        set { subframeHandler.onEvent = newValue }
    }

    init() {
        userContentController.add(subframeHandler, contentWorld: ContentWorlds.browser, name: Self.frameHandlerName)
        userContentController.addUserScript(WKUserScript(
            source: Self.frameAnnouncementScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false,
            in: ContentWorlds.browser
        ))
    }

    func make() -> WKWebViewConfiguration {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.userContentController = userContentController
        configuration.applicationNameForUserAgent = Self.applicationNameForUserAgent
        configuration.preferences.isElementFullscreenEnabled = true
        configuration.allowsAirPlayForMediaPlayback = true
        return configuration
    }

    /// Present as the installed Safari so sites serve their WebKit experience.
    static let applicationNameForUserAgent: String = {
        let safari = Bundle(url: URL(fileURLWithPath: "/Applications/Safari.app"))
        let version = safari?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "18.0"
        return "Version/\(version) Safari/605.1.15"
    }()
}
