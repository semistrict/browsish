import AppKit
import LoopinBrowserCore
import WebKit

/// The internal pages served from `web/` in the app bundle.
enum InternalPage: String {
    case agent = "agent.html"
    case popup = "popup.html"

    var client: BridgeClient {
        switch self {
        case .agent: .agent
        case .popup: .popup
        }
    }
}

/// Builds the web views for internal pages: served over `loopin://app`, given
/// the `loopinHost` bridge, and kept in their own website data store so their
/// storage never mixes with browsing.
@MainActor
final class InternalPageFactory {
    /// Fixed so the internal pages keep their own persistent data store across launches.
    private static let dataStoreID = UUID(uuid: (0x6C, 0x6F, 0x6F, 0x70, 0x69, 0x6E, 0x40, 0x00,
                                                 0x80, 0x00, 0x69, 0x6E, 0x74, 0x65, 0x72, 0x6E))

    private let schemeHandler: InternalSchemeHandler
    private let dataStore = WKWebsiteDataStore(forIdentifier: InternalPageFactory.dataStoreID)
    private let navigation: InternalPageNavigation

    /// Announces each internal web view whose page finished loading.
    var pageLoads: Observers<WKWebView> { navigation.pageLoads }

    /// Whether the web view's current page has finished loading (and no newer navigation has started).
    func hasFinishedLoading(_ webView: WKWebView) -> Bool {
        navigation.finished.contains(webView)
    }

    /// Opens a web URL an internal page navigated to or opened (links, `window.open`) in a browsing
    /// tab, given the internal page's web view. Internal pages themselves never leave `loopin://app`.
    var onOpenWebLink: (@MainActor (URL, WKWebView) -> Void)? {
        get { navigation.openInBrowser }
        set { navigation.openInBrowser = newValue }
    }

    init(webRoot: URL) {
        schemeHandler = InternalSchemeHandler(root: webRoot)
        navigation = InternalPageNavigation()
    }

    func makeWebView(for page: InternalPage, router: BridgeRouter,
                     configure: (WKWebViewConfiguration) -> Void = { _ in }) -> WKWebView
    {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
        configuration.setURLSchemeHandler(schemeHandler, forURLScheme: InternalScheme.name)
        configuration.userContentController.addScriptMessageHandler(
            BridgeMessageHandler(client: page.client, router: router), contentWorld: .page,
            name: BridgeMessageHandler.name)
        configure(configuration)

        let webView = WKWebView(frame: .zero, configuration: configuration)
        #if DEBUG
        // The agent page holds private keys; only debug builds expose it to Web Inspector.
        webView.isInspectable = true
        #endif
        webView.navigationDelegate = navigation
        webView.uiDelegate = navigation
        return webView
    }

    func load(_ page: InternalPage, in webView: WKWebView) {
        guard let url = InternalScheme.url(page.rawValue) else { return }
        webView.load(URLRequest(url: url))
    }
}

/// Keeps internal pages on `loopin://app` and sends web links to browsing tabs.
@MainActor
private final class InternalPageNavigation: NSObject, WKNavigationDelegate, WKUIDelegate {
    let pageLoads = Observers<WKWebView>()
    /// Held weakly: a discarded web view (a closed popover's) must not make a later one that
    /// reuses its address read as loaded, as an `ObjectIdentifier` set would.
    let finished = NSHashTable<WKWebView>.weakObjects()
    var openInBrowser: (@MainActor (URL, WKWebView) -> Void)?

    private func isWeb(_ url: URL) -> Bool {
        ["http", "https"].contains(url.scheme?.lowercased() ?? "")
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if url.scheme == InternalScheme.name || url.absoluteString == "about:blank" {
            return .allow
        }
        if action.targetFrame?.isMainFrame ?? true {
            if isWeb(url) {
                openInBrowser?(url, webView)
            }
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView?
    {
        if let url = action.request.url, isWeb(url) {
            openInBrowser?(url, webView)
        }
        return nil
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        finished.remove(webView)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finished.add(webView)
        pageLoads.notify(webView)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async
    {
        await JavaScriptPanels.alert(message: message, frame: frame, window: webView.window)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async -> Bool
    {
        await JavaScriptPanels.confirm(message: message, frame: frame, window: webView.window)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo) async -> String?
    {
        await JavaScriptPanels.prompt(message: prompt, defaultText: defaultText, frame: frame, window: webView.window)
    }
}
