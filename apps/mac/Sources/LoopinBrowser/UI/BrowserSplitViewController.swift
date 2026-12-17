import AppKit

/// The window's sidebar/content split. The sidebar collapses and expands with
/// the standard `toggleSidebar(_:)` action (toolbar button, View ▸ Show/Hide
/// Sidebar, ⌃⌘S). Its width and collapsed state are remembered in user
/// defaults and restored when the window first appears.
final class BrowserSplitViewController: NSSplitViewController {
    private static let widthDefaultsKey = "LoopinTabSidebarWidth"
    private static let collapsedDefaultsKey = "LoopinTabSidebarCollapsed"
    private static let defaultWidth: CGFloat = 220

    /// Announces the sidebar's new collapsed state each time it changes.
    let sidebarCollapseChanges = Observers<Bool>()
    /// Nil until the saved layout has been applied; changes before that are layout, not the user.
    private var lastCollapsed: Bool?

    init(sidebar: NSViewController, content: NSView) {
        super.init(nibName: nil, bundle: nil)

        let sidebarItem = NSSplitViewItem(sidebarWithViewController: sidebar)
        sidebarItem.minimumThickness = 180
        sidebarItem.maximumThickness = 420
        sidebarItem.canCollapse = true
        sidebarItem.allowsFullHeightLayout = true

        let contentItem = NSSplitViewItem(viewController: WebContentViewController(container: content))
        contentItem.minimumThickness = 360

        splitView.isVertical = true
        splitView.dividerStyle = .thin
        addSplitViewItem(sidebarItem)
        addSplitViewItem(contentItem)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    var isSidebarCollapsed: Bool { splitViewItems.first?.isCollapsed ?? true }

    var sidebarWidth: CGFloat { splitViewItems.first?.viewController.view.frame.width ?? 0 }

    func setSidebarWidth(_ width: CGFloat) {
        splitView.setPosition(width, ofDividerAt: 0)
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        guard lastCollapsed == nil, let sidebarItem = splitViewItems.first else { return }
        let defaults = UserDefaults.standard
        let width = defaults.object(forKey: Self.widthDefaultsKey) as? Double
        setSidebarWidth(width.map { CGFloat($0) } ?? Self.defaultWidth)
        sidebarItem.isCollapsed = defaults.bool(forKey: Self.collapsedDefaultsKey)
        lastCollapsed = sidebarItem.isCollapsed
    }

    override func splitViewDidResizeSubviews(_ notification: Notification) {
        super.splitViewDidResizeSubviews(notification)
        guard let lastCollapsed else { return }
        let collapsed = isSidebarCollapsed
        let defaults = UserDefaults.standard
        if !collapsed, sidebarWidth > 0 {
            defaults.set(Double(sidebarWidth), forKey: Self.widthDefaultsKey)
        }
        guard collapsed != lastCollapsed else { return }
        self.lastCollapsed = collapsed
        defaults.set(collapsed, forKey: Self.collapsedDefaultsKey)
        sidebarCollapseChanges.notify(collapsed)
    }
}

/// Hosts the web content below the toolbar (the window has a full-size
/// content view so the sidebar can run under the titlebar).
private final class WebContentViewController: NSViewController {
    private let container: NSView

    init(container: NSView) {
        self.container = container
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func loadView() {
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 900, height: 700))
        container.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(container)
        NSLayoutConstraint.activate([
            container.topAnchor.constraint(equalTo: root.safeAreaLayoutGuide.topAnchor),
            container.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            container.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            container.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])
        view = root
    }
}
