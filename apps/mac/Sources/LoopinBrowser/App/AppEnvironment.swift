import AppKit
import LoopinBrowserCore
import WebKit

/// The composition root: builds the browser, the internal pages and the
/// bridge, and wires them together.
@MainActor
final class AppEnvironment {
    static let bundleIdentifier = "com.semistrict.loopin.browser"

    let store: KeyValueStore
    let browser: Browser
    let pages: InternalPageFactory
    let agent = AgentHost()
    let broadcaster: BridgeEventBroadcaster
    let indicator: IndicatorController
    let popup: PopupController
    let clipboard: PasteboardClipboard
    let router: BridgeRouter
    let windows: WindowCoordinator

    init(webRoot: URL, storageURL: URL, background: Bool) {
        clipboard = PasteboardClipboard(pasteboard: background ? NSPasteboard.withUniqueName() : .general)
        store = KeyValueStore(fileURL: storageURL)
        let browser = Browser(configuration: BrowsingConfiguration())
        self.browser = browser
        pages = InternalPageFactory(webRoot: webRoot)
        broadcaster = BridgeEventBroadcaster(browser: browser)
        indicator = IndicatorController(browser: browser)
        popup = PopupController(factory: pages, broadcaster: broadcaster)
        router = BridgeRouter(storage: store, tabs: BrowserTabsService(browser: browser), indicator: indicator,
                              core: agent, popup: popup, clipboard: clipboard, events: broadcaster)
        popup.router = router
        windows = WindowCoordinator(browser: browser, indicator: indicator, popup: popup, background: background)
        pages.onOpenWebLink = { [weak self] url, source in self?.openWebLink(url, from: source) }
    }

    /// Starts the agent page and opens the first window, showing `urls` if the app was launched to
    /// open some (see `open(_:)`), else a blank page.
    func start(opening urls: [URL] = []) {
        agent.start(factory: pages, router: router)
        if let agentView = agent.webView {
            broadcaster.register(agentView)
        }
        browser.openWindow(with: urls.first)
        open(Array(urls.dropFirst()))
    }

    /// Opens URLs another app handed us (`open -b com.semistrict.loopin.browser <url>`, a link
    /// clicked elsewhere with Loopin as the default browser), each in a new selected tab of the
    /// front window, and brings the app forward. Every tab is shared, so the agent can use them.
    func open(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        for url in urls {
            browser.openTabInFocusedWindow(url)
        }
        if let window = browser.focusedWindow { windows.bringToFront(window.id) }
    }

    /// The AppKit window of the browser window the user last focused, whether or not the app is
    /// active (e.g. launched in the background).
    var frontWindow: NSWindow? {
        browser.focusedWindow.flatMap { browser.presenter?.browser(browser, nsWindowFor: $0.id) }
    }

    /// A web link an internal page opened (the popup's `target="_blank"` links): it opens in a new
    /// browsing tab, and the popover makes way for it, as an extension popup closes.
    private func openWebLink(_ url: URL, from source: WKWebView) {
        browser.openTabInFocusedWindow(url)
        if source === popup.webView {
            popup.closePopup()
        }
    }

    /// Where loopin's state (session, keys, shared tabs) lives across launches.
    static func defaultStorageURL() -> URL {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return support.appendingPathComponent(bundleIdentifier).appendingPathComponent("storage.json")
    }
}
