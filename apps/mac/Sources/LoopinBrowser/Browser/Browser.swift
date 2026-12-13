import AppKit
import LoopinBrowserCore
import WebKit

/// Something that happened to the browser's windows and tabs.
enum BrowserChange {
    case windowOpened(WindowID)
    case windowClosed(WindowID)
    case tabOpened(TabID, window: WindowID)
    case tabClosed(TabID, window: WindowID)
    case tabSelected(TabID, window: WindowID)
    /// A bridge-visible field changed.
    case tabUpdated(TabID, TabChange)
    /// Loading progress, back/forward availability or favicon image changed.
    case tabChromeChanged(TabID)
}

/// The tabs of one window, in order, with the selection.
@MainActor
final class BrowserWindowModel {
    let id: WindowID
    fileprivate(set) var order = TabOrder()
    fileprivate var tabs: [TabID: BrowserTab] = [:]

    fileprivate init(id: WindowID) {
        self.id = id
    }

    var orderedTabs: [BrowserTab] { order.ids.compactMap { tabs[$0] } }
    var selectedTab: BrowserTab? { order.selected.flatMap { tabs[$0] } }
    func tab(_ id: TabID) -> BrowserTab? { tabs[id] }
}

/// Supplies the AppKit windows that present window models.
@MainActor
protocol BrowserPresenter: AnyObject {
    func bringToFront(_ windowID: WindowID)
    func browser(_ browser: Browser, didOpenWindow window: BrowserWindowModel)
    func browser(_ browser: Browser, nsWindowFor windowID: WindowID) -> NSWindow?
}

/// All browsing windows and tabs, with app-wide unique ids. Every structural
/// change goes through here and is announced on `changes`.
@MainActor
final class Browser {
    let changes = Observers<BrowserChange>()
    weak var presenter: BrowserPresenter?
    /// Names this run of the app; tab and window ids start over on every launch.
    let sessionID = UUID().uuidString

    private let configuration: BrowsingConfiguration
    private let faviconLoader = FaviconLoader()
    private var tabIDs = IDAllocator()
    private var windowIDs = IDAllocator()
    private var windowOrder: [WindowID] = []
    private var windows: [WindowID: BrowserWindowModel] = [:]
    /// The window the user last focused (the one `tabs.active` reports).
    private(set) var focusedWindowID: WindowID?

    init(configuration: BrowsingConfiguration) {
        self.configuration = configuration
        configuration.onSubframeEvent = { [weak self] webView, event in
            guard let tab = self?.tab(for: webView) else { return }
            switch event {
            case .ready(let key, let frameInfo):
                tab.registerSubframe(frameInfo, key: key)
            case .hide(let key):
                tab.unregisterSubframe(key: key)
            }
        }
    }

    private func tab(for webView: WKWebView) -> BrowserTab? {
        for window in allWindows {
            if let found = window.orderedTabs.first(where: { $0.webView === webView }) {
                return found
            }
        }
        return nil
    }

    // MARK: - Queries

    var allWindows: [BrowserWindowModel] { windowOrder.compactMap { windows[$0] } }

    func window(_ id: WindowID) -> BrowserWindowModel? { windows[id] }

    var focusedWindow: BrowserWindowModel? {
        focusedWindowID.flatMap { windows[$0] } ?? allWindows.first
    }

    func tab(_ id: TabID) -> (tab: BrowserTab, window: BrowserWindowModel)? {
        for window in allWindows {
            if let tab = window.tab(id) { return (tab, window) }
        }
        return nil
    }

    func info(_ tab: BrowserTab, in window: BrowserWindowModel) -> TabInfo {
        tab.info(windowId: window.id, active: window.order.selected == tab.id)
    }

    // MARK: - Windows

    /// Opens a window with one tab showing `url` (or a blank page).
    @discardableResult
    func openWindow(with url: URL? = nil) -> (window: BrowserWindowModel, tab: BrowserTab) {
        let window = BrowserWindowModel(id: windowIDs.allocate())
        windows[window.id] = window
        windowOrder.append(window.id)
        focusedWindowID = window.id
        changes.notify(.windowOpened(window.id))
        presenter?.browser(self, didOpenWindow: window)
        let tab = openTab(in: window, url: url, select: true)
        return (window, tab)
    }

    func closeWindow(_ id: WindowID) {
        guard let window = windows[id] else { return }
        for tab in window.orderedTabs {
            removeTab(tab, from: window)
        }
        windows[id] = nil
        windowOrder.removeAll { $0 == id }
        if focusedWindowID == id { focusedWindowID = windowOrder.last }
        changes.notify(.windowClosed(id))
    }

    func windowDidBecomeKey(_ id: WindowID) {
        guard windows[id] != nil else { return }
        focusedWindowID = id
    }

    // MARK: - Tabs

    /// Opens a tab. Without a `url` it shows a blank page.
    /// - Parameter webConfiguration: the configuration WebKit supplies for `window.open`.
    @discardableResult
    func openTab(in window: BrowserWindowModel, url: URL?, openedBy opener: TabID? = nil, select: Bool,
                 webConfiguration: WKWebViewConfiguration? = nil) -> BrowserTab
    {
        let tab = BrowserTab(id: tabIDs.allocate(), configuration: webConfiguration ?? configuration.make(),
                             faviconLoader: faviconLoader)
        tab.delegate = self
        window.tabs[tab.id] = tab
        let previousSelection = window.order.selected
        window.order.insert(tab.id, openedBy: opener, select: select)
        changes.notify(.tabOpened(tab.id, window: window.id))
        if window.order.selected != previousSelection {
            changes.notify(.tabSelected(tab.id, window: window.id))
        }
        if webConfiguration == nil {
            if let url { tab.load(url) } else { tab.loadBlank() }
        }
        return tab
    }

    /// Opens `url` in a new selected tab of the focused window, or in a new window.
    @discardableResult
    func openTabInFocusedWindow(_ url: URL, select: Bool = true) -> (window: BrowserWindowModel, tab: BrowserTab) {
        guard let window = focusedWindow else { return openWindow(with: url) }
        return (window, openTab(in: window, url: url, select: select))
    }

    func closeTab(_ id: TabID) {
        guard let (tab, window) = tab(id) else { return }
        removeTab(tab, from: window)
        if window.order.isEmpty {
            closeWindow(window.id)
        }
    }

    func selectTab(_ id: TabID) {
        guard let (_, window) = tab(id), window.order.select(id) else { return }
        changes.notify(.tabSelected(id, window: window.id))
    }

    private func removeTab(_ tab: BrowserTab, from window: BrowserWindowModel) {
        let selectionChanged = window.order.remove(tab.id)
        window.tabs[tab.id] = nil
        tab.close()
        changes.notify(.tabClosed(tab.id, window: window.id))
        if selectionChanged, let selected = window.order.selected {
            changes.notify(.tabSelected(selected, window: window.id))
        }
    }
}

extension Browser: BrowserTabDelegate {
    func tab(_ tab: BrowserTab, didUpdate change: TabChange) {
        changes.notify(.tabUpdated(tab.id, change))
    }

    func tabChromeStateDidChange(_ tab: BrowserTab) {
        changes.notify(.tabChromeChanged(tab.id))
    }

    func tab(_ tab: BrowserTab, openTabWith configuration: WKWebViewConfiguration?, url: URL?,
             inBackground: Bool) -> BrowserTab?
    {
        guard let (_, window) = self.tab(tab.id) else { return nil }
        return openTab(in: window, url: url, openedBy: tab.id, select: !inBackground,
                       webConfiguration: configuration)
    }

    func tabDidRequestClose(_ tab: BrowserTab) {
        closeTab(tab.id)
    }

    func windowForDialog(from tab: BrowserTab) -> NSWindow? {
        guard let (_, window) = self.tab(tab.id) else { return nil }
        selectTab(tab.id)
        return presenter?.browser(self, nsWindowFor: window.id)
    }
}
