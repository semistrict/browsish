import AppKit
import LoopinBrowserCore
import WebKit

/// One browser window: a collapsible tab sidebar, the selected tab's page, and
/// a toolbar (sidebar toggle, navigation, address bar, loopin button). Presents a `BrowserWindowModel` and
/// sends user intent back to the `Browser`.
@MainActor
final class BrowserWindowController: NSWindowController {
    let model: BrowserWindowModel
    private let browser: Browser
    private let indicator: IndicatorController
    private let popup: PopupController

    private let sidebar = TabSidebarViewController()
    private let container = WebContainerView(frame: .zero)
    private let addressField = AddressField(frame: .zero)
    private let toolbarItems: BrowserToolbarItems
    private var observations: [ObservationToken] = []
    private var isClosingFromModel = false
    private var focusedTabID: TabID?
    private static let defaultSize = NSSize(width: 1200, height: 820)

    init(model: BrowserWindowModel, browser: Browser, indicator: IndicatorController, popup: PopupController) {
        self.model = model
        self.browser = browser
        self.indicator = indicator
        self.popup = popup
        toolbarItems = BrowserToolbarItems(addressField: addressField)

        let window = NSWindow(contentRect: NSRect(origin: .zero, size: Self.defaultSize),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered,
                              defer: false)
        window.titleVisibility = .hidden
        window.toolbarStyle = .unified
        window.tabbingMode = .disallowed
        window.minSize = NSSize(width: 520, height: 320)
        window.isReleasedWhenClosed = false
        super.init(window: window)

        buildContent(in: window)
        buildToolbar(in: window)
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("BrowserWindow")

        observations = [
            browser.changes.add { [weak self] change in self?.browserDidChange(change) },
            indicator.changes.add { [weak self] _ in self?.refreshIndicators() },
        ]
        refreshAll()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    /// The loopin toolbar button, which shows the indicator.
    var loopinButton: NSButton { toolbarItems.loopinButton }
    /// The loopin toolbar item, which anchors the popover.
    var loopinItem: NSToolbarItem? { toolbarItems.loopinItem }

    var splitViewController: BrowserSplitViewController? {
        window?.contentViewController as? BrowserSplitViewController
    }

    // MARK: - Building

    private func buildContent(in window: NSWindow) {
        sidebar.delegate = self
        let split = BrowserSplitViewController(sidebar: sidebar, content: container)
        split.view.frame = NSRect(origin: .zero, size: Self.defaultSize)
        window.contentViewController = split

        addressField.onSubmit = { [weak self] text in self?.submitAddress(text) }
        addressField.onCancel = { [weak self] in self?.cancelAddressEditing() }
    }

    private func buildToolbar(in window: NSWindow) {
        toolbarItems.backButton.target = self
        toolbarItems.backButton.action = #selector(goBackInHistory(_:))
        toolbarItems.forwardButton.target = self
        toolbarItems.forwardButton.action = #selector(goForwardInHistory(_:))
        toolbarItems.reloadButton.target = self
        toolbarItems.reloadButton.action = #selector(reloadOrStop(_:))
        toolbarItems.loopinButton.target = self
        toolbarItems.loopinButton.action = #selector(toggleLoopinPopup(_:))

        let toolbar = NSToolbar(identifier: "BrowserToolbar")
        toolbar.delegate = toolbarItems
        toolbar.displayMode = .iconOnly
        toolbar.allowsUserCustomization = false
        window.toolbar = toolbar
    }

    // MARK: - Model → view

    private func browserDidChange(_ change: BrowserChange) {
        switch change {
        case .windowClosed(let id) where id == model.id:
            isClosingFromModel = true
            close()
            observations.forEach { $0.cancel() }
        case .tabOpened(_, let window), .tabClosed(_, let window), .tabSelected(_, let window):
            guard window == model.id else { return }
            refreshAll()
        case .tabUpdated(let tabId, _), .tabChromeChanged(let tabId):
            guard model.tab(tabId) != nil else { return }
            refreshTabList()
            if tabId == model.order.selected { refreshChrome() }
        case .windowOpened, .windowClosed:
            break
        }
    }

    private func refreshAll() {
        container.update(webViews: model.orderedTabs.map(\.webView), selected: model.selectedTab?.webView)
        let selectionChanged = model.selectedTab.map { $0.id != focusedTabID } ?? false
        if selectionChanged {
            // Typing in the address bar belonged to the previous tab: end it so the bar shows this tab's URL.
            window?.makeFirstResponder(nil)
        }
        refreshChrome()
        refreshIndicators()
        // Move focus only when the selection changes, never under the user's typing otherwise.
        if selectionChanged, let selected = model.selectedTab {
            focusedTabID = selected.id
            if selected.isBlank {
                addressField.focusAndSelectAll()
            } else {
                window?.makeFirstResponder(selected.webView)
            }
        }
    }

    private func refreshTabList() {
        let items = model.orderedTabs.map { tab in
            TabListItem(id: tab.id, title: tab.displayTitle, favicon: tab.favicon, isLoading: tab.webView.isLoading,
                        sharing: indicator.board.perTab[tab.id])
        }
        sidebar.update(items: items, selected: model.order.selected)
    }

    private func refreshChrome() {
        guard let tab = model.selectedTab else { return }
        window?.title = tab.displayTitle
        addressField.display(tab.isBlank ? "" : tab.url?.absoluteString ?? "")
        toolbarItems.backButton.isEnabled = tab.webView.canGoBack
        toolbarItems.forwardButton.isEnabled = tab.webView.canGoForward
        toolbarItems.showLoading(tab.webView.isLoading)
    }

    private func refreshIndicators() {
        let state = indicator.board.effective(for: model.order.selected)
        toolbarItems.loopinButton.image = IndicatorArtwork.toolbarImage(for: state)
        toolbarItems.loopinButton.toolTip = state?.title ?? "loopin"
        refreshTabList()
    }

    // MARK: - Address bar

    private func submitAddress(_ text: String) {
        guard let url = AddressInput.url(for: text), let tab = model.selectedTab else { return }
        tab.load(url)
        window?.makeFirstResponder(tab.webView)
    }

    private func cancelAddressEditing() {
        guard let tab = model.selectedTab else { return }
        addressField.abortEditing()
        addressField.stringValue = tab.isBlank ? "" : tab.url?.absoluteString ?? ""
        window?.makeFirstResponder(tab.webView)
    }

    // MARK: - Actions (menu items and toolbar)

    @objc func newTab(_ sender: Any?) {
        browser.openTab(in: model, url: nil, select: true)
    }

    @objc func closeTab(_ sender: Any?) {
        guard let id = model.order.selected else { return }
        browser.closeTab(id)
    }

    @objc func focusAddressBar(_ sender: Any?) {
        addressField.focusAndSelectAll()
    }

    @objc func reloadPage(_ sender: Any?) {
        model.selectedTab?.webView.reload()
    }

    @objc func reloadOrStop(_ sender: Any?) {
        guard let webView = model.selectedTab?.webView else { return }
        if webView.isLoading { webView.stopLoading() } else { webView.reload() }
    }

    @objc func goBackInHistory(_ sender: Any?) {
        model.selectedTab?.webView.goBack()
    }

    @objc func goForwardInHistory(_ sender: Any?) {
        model.selectedTab?.webView.goForward()
    }

    @objc func selectNextTab(_ sender: Any?) {
        model.order.tab(offsetFromSelected: 1).map(browser.selectTab)
    }

    @objc func selectPreviousTab(_ sender: Any?) {
        model.order.tab(offsetFromSelected: -1).map(browser.selectTab)
    }

    /// ⌘1…⌘9; the menu item's tag is the number.
    @objc func selectTabByNumber(_ sender: Any?) {
        guard let item = sender as? NSMenuItem else { return }
        model.order.tab(forShortcutNumber: item.tag).map(browser.selectTab)
    }

    @objc func zoomIn(_ sender: Any?) { adjustZoom(by: 0.1) }
    @objc func zoomOut(_ sender: Any?) { adjustZoom(by: -0.1) }
    @objc func actualSize(_ sender: Any?) { model.selectedTab?.webView.pageZoom = 1 }

    private func adjustZoom(by delta: CGFloat) {
        guard let webView = model.selectedTab?.webView else { return }
        webView.pageZoom = min(3, max(0.3, webView.pageZoom + delta))
    }

    @objc func toggleLoopinPopup(_ sender: Any?) {
        guard let item = toolbarItems.loopinItem else { return }
        popup.toggle(relativeTo: item)
    }
}

extension BrowserWindowController: NSMenuItemValidation {
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        let webView = model.selectedTab?.webView
        switch menuItem.action {
        case #selector(goBackInHistory(_:)): return webView?.canGoBack ?? false
        case #selector(goForwardInHistory(_:)): return webView?.canGoForward ?? false
        case #selector(selectNextTab(_:)), #selector(selectPreviousTab(_:)): return model.order.count > 1
        case #selector(selectTabByNumber(_:)): return model.order.tab(forShortcutNumber: menuItem.tag) != nil
        default: return true
        }
    }
}

extension BrowserWindowController: NSWindowDelegate {
    func windowWillClose(_ notification: Notification) {
        guard !isClosingFromModel else { return }
        observations.forEach { $0.cancel() }
        browser.closeWindow(model.id)
    }

    func windowDidBecomeKey(_ notification: Notification) {
        browser.windowDidBecomeKey(model.id)
    }
}

extension BrowserWindowController: TabSidebarDelegate {
    func tabSidebar(_ sidebar: TabSidebarViewController, didSelect id: TabID) {
        browser.selectTab(id)
    }

    func tabSidebar(_ sidebar: TabSidebarViewController, didClose id: TabID) {
        browser.closeTab(id)
    }

    func tabSidebarDidRequestNewTab(_ sidebar: TabSidebarViewController) {
        newTab(nil)
    }
}
