import AppKit
import LoopinBrowserCore
import WebKit

@MainActor
protocol BrowserTabDelegate: AnyObject {
    /// A bridge-visible field changed (status, url, title, favicon URL).
    func tab(_ tab: BrowserTab, didUpdate change: TabChange)
    /// Chrome-only state changed: loading progress, back/forward, favicon image.
    func tabChromeStateDidChange(_ tab: BrowserTab)
    /// Opens a tab next to `tab`. With a `configuration`, WebKit is asking for
    /// the web view of a `window.open`/target=_blank navigation.
    func tab(_ tab: BrowserTab, openTabWith configuration: WKWebViewConfiguration?, url: URL?,
             inBackground: Bool) -> BrowserTab?
    func tabDidRequestClose(_ tab: BrowserTab)
    /// Selects the tab (dialogs are modal to it) and returns the window to present on.
    func windowForDialog(from tab: BrowserTab) -> NSWindow?
}

/// One browsing tab: its web view, the navigation/UI policy, and the state
/// the tab strip and the bridge read.
@MainActor
final class BrowserTab: NSObject {
    let id: TabID
    let webView: WKWebView
    weak var delegate: BrowserTabDelegate?

    private(set) var status: TabStatus = .complete
    private(set) var favIconURL: URL?
    private(set) var favicon: NSImage?
    private(set) var isClosed = false

    private let faviconLoader: FaviconLoader
    private var observations: [NSKeyValueObservation] = []
    private var reportedTitle = ""
    private var reportedURL = "about:blank"
    private var pendingCalls: [UUID: @MainActor (Result<JSONValue, BridgeError>) -> Void] = [:]
    private var subframes: [Int: WKFrameInfo] = [:]
    private var subframeIDByKey: [String: Int] = [:]
    private var nextFrameID = 1

    init(id: TabID, configuration: WKWebViewConfiguration, faviconLoader: FaviconLoader) {
        self.id = id
        self.faviconLoader = faviconLoader
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        webView.isInspectable = true
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsMagnification = true
        webView.navigationDelegate = self
        webView.uiDelegate = self
        observe()
    }

    // MARK: - State

    var url: URL? { webView.url }
    var title: String { webView.title ?? "" }

    /// The title the tab strip and window show.
    var displayTitle: String {
        if !title.isEmpty { return title }
        if let host = url?.host(), !host.isEmpty { return host }
        if let url, url.absoluteString != "about:blank" { return url.absoluteString }
        return "New Tab"
    }

    var isBlank: Bool { url == nil || url?.absoluteString == "about:blank" }

    func info(windowId: WindowID, active: Bool) -> TabInfo {
        TabInfo(tabId: id, windowId: windowId, url: url?.absoluteString ?? "about:blank", title: title,
                favIconUrl: favIconURL?.absoluteString, status: status, active: active)
    }

    // MARK: - Commands

    func load(_ url: URL) {
        webView.load(URLRequest(url: url))
    }

    /// Shows an empty `about:blank` document.
    func loadBlank() {
        webView.loadHTMLString("", baseURL: nil)
    }

    /// Registers or refreshes a subframe's `WKFrameInfo` keyed by its per-document token so
    /// multi-frame scripting can address it by ID without duplicating entries on `pageshow`.
    func registerSubframe(_ frameInfo: WKFrameInfo, key: String) {
        guard !isClosed, !frameInfo.isMainFrame else { return }
        if let existingID = subframeIDByKey[key] {
            subframes[existingID] = frameInfo
            return
        }
        let frameID = nextFrameID
        nextFrameID += 1
        subframeIDByKey[key] = frameID
        subframes[frameID] = frameInfo
    }

    /// Removes a subframe whose document fired `pagehide` (navigated away or removed from DOM).
    func unregisterSubframe(key: String) {
        guard let frameID = subframeIDByKey.removeValue(forKey: key) else { return }
        subframes.removeValue(forKey: frameID)
    }

    private func clearSubframes() {
        subframes.removeAll()
        subframeIDByKey.removeAll()
    }

    /// Known frame IDs for this tab: `0` (main frame) followed by registered subframes.
    var frameIDs: [Int] {
        [0] + subframes.keys.sorted()
    }

    /// Runs `body` as an async function in `frameId` (`nil` or `0` = main frame). Settles with an
    /// error if the tab closes before the page answers.
    func evaluate(body: String, arguments: [String: JSONValue], world: WKContentWorld,
                  frameId: Int? = nil) async throws -> JSONValue
    {
        guard !isClosed else { throw BridgeError.noTab(id) }
        let targetFrame: WKFrameInfo?
        if let frameId, frameId != 0 {
            guard let found = subframes[frameId] else {
                throw BridgeError("The frame targeted in tab \(id) no longer exists")
            }
            targetFrame = found
        } else {
            targetFrame = nil
        }

        let callID = UUID()
        return try await withCheckedThrowingContinuation { continuation in
            pendingCalls[callID] = { result in continuation.resume(with: result) }
            JavaScriptEvaluation.start(in: webView, body: body, arguments: arguments, world: world,
                                       frame: targetFrame, context: "tab \(id)") { [weak self] result in
                if case .failure(let err) = result, let frameId, frameId != 0,
                   err.message.contains("no longer exists")
                {
                    self?.subframes.removeValue(forKey: frameId)
                    if let key = self?.subframeIDByKey.first(where: { $0.value == frameId })?.key {
                        self?.subframeIDByKey.removeValue(forKey: key)
                    }
                }
                self?.pendingCalls.removeValue(forKey: callID)?(result)
            }
        }
    }

    /// The visible viewport as an image, whether or not the tab is on screen.
    func snapshot() async throws -> NSImage {
        guard !isClosed else { throw BridgeError.noTab(id) }
        let configuration = WKSnapshotConfiguration()
        configuration.afterScreenUpdates = true
        do {
            return try await webView.takeSnapshot(configuration: configuration)
        } catch {
            throw BridgeError("Could not capture tab \(id): \(error.localizedDescription)")
        }
    }

    /// Tears the tab down; outstanding evaluations fail.
    func close() {
        guard !isClosed else { return }
        isClosed = true
        observations.removeAll()
        clearSubframes()
        let calls = pendingCalls
        pendingCalls.removeAll()
        for settle in calls.values {
            settle(.failure(BridgeError("Tab \(id) was closed before the JavaScript call finished")))
        }
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.removeFromSuperview()
    }

    // MARK: - Observation

    private func observe() {
        observations = [
            webView.observe(\.title, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.titleChanged() }
            },
            webView.observe(\.url, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.urlChanged() }
            },
            webView.observe(\.isLoading, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.chromeStateChanged() }
            },
            webView.observe(\.estimatedProgress, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.chromeStateChanged() }
            },
            webView.observe(\.canGoBack, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.chromeStateChanged() }
            },
            webView.observe(\.canGoForward, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.chromeStateChanged() }
            },
        ]
    }

    private func titleChanged() {
        guard title != reportedTitle else { return }
        reportedTitle = title
        delegate?.tab(self, didUpdate: TabChange(title: title))
    }

    private func urlChanged() {
        let current = url?.absoluteString ?? "about:blank"
        guard current != reportedURL else { return }
        reportedURL = current
        delegate?.tab(self, didUpdate: TabChange(url: current))
    }

    private func chromeStateChanged() {
        delegate?.tabChromeStateDidChange(self)
    }

    private func setStatus(_ status: TabStatus) {
        self.status = status
        delegate?.tab(self, didUpdate: TabChange(status: status))
    }

    private func refreshFavicon() {
        Task { [weak self, faviconLoader, webView] in
            let iconURL = await faviconLoader.discoverIconURL(in: webView)
            guard let self, !self.isClosed, iconURL != self.favIconURL else { return }
            self.favIconURL = iconURL
            self.favicon = nil
            self.chromeStateChanged()
            if let iconURL {
                self.delegate?.tab(self, didUpdate: TabChange(favIconUrl: iconURL.absoluteString))
                let image = await faviconLoader.image(for: iconURL)
                guard !self.isClosed, self.favIconURL == iconURL else { return }
                self.favicon = image
                self.chromeStateChanged()
            }
        }
    }
}

// MARK: - Navigation

extension BrowserTab: WKNavigationDelegate {
    /// Schemes the web view loads itself; anything else goes to its macOS handler app.
    private static let webSchemes: Set<String> = ["http", "https", "about", "data", "blob", "file", "javascript"]

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 preferences: WKWebpagePreferences) async -> (WKNavigationActionPolicy, WKWebpagePreferences)
    {
        guard let url = action.request.url, let scheme = url.scheme?.lowercased() else { return (.cancel, preferences) }
        if scheme == InternalScheme.name {
            return (.cancel, preferences)
        }
        if !Self.webSchemes.contains(scheme) {
            if action.targetFrame?.isMainFrame ?? true {
                NSWorkspace.shared.open(url)
            }
            return (.cancel, preferences)
        }
        if action.shouldPerformDownload {
            return (.download, preferences)
        }
        // ⌘-click opens a background tab, ⇧⌘-click a foreground one.
        if action.navigationType == .linkActivated, action.modifierFlags.contains(.command) {
            _ = delegate?.tab(self, openTabWith: nil, url: url, inBackground: !action.modifierFlags.contains(.shift))
            return (.cancel, preferences)
        }
        return (.allow, preferences)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async
        -> WKNavigationResponsePolicy
    {
        response.isForMainFrame && !response.canShowMIMEType ? .download : .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = DownloadSaver.shared
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = DownloadSaver.shared
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        clearSubframes()
        setStatus(.loading)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        clearSubframes()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        setStatus(.complete)
        refreshFavicon()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        setStatus(.complete)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: any Error)
    {
        setStatus(.complete)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if status == .loading { setStatus(.complete) }
        webView.reload()
    }
}

// MARK: - UI

extension BrowserTab: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView?
    {
        let background = action.modifierFlags.contains(.command) && !action.modifierFlags.contains(.shift)
        return delegate?.tab(self, openTabWith: configuration, url: nil, inBackground: background)?.webView
    }

    func webViewDidClose(_ webView: WKWebView) {
        delegate?.tabDidRequestClose(self)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async
    {
        await JavaScriptPanels.alert(message: message, frame: frame, window: delegate?.windowForDialog(from: self))
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async -> Bool
    {
        await JavaScriptPanels.confirm(message: message, frame: frame, window: delegate?.windowForDialog(from: self))
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo) async -> String?
    {
        await JavaScriptPanels.prompt(message: prompt, defaultText: defaultText, frame: frame,
                                      window: delegate?.windowForDialog(from: self))
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo) async -> [URL]?
    {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        guard let window = delegate?.windowForDialog(from: self) else {
            return panel.runModal() == .OK ? panel.urls : nil
        }
        return await panel.beginSheetModal(for: window) == .OK ? panel.urls : nil
    }
}
