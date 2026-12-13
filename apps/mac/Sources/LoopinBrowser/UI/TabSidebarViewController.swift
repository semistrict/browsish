import AppKit
import LoopinBrowserCore

/// What one row of the tab sidebar shows.
struct TabListItem: Equatable {
    var id: TabID
    var title: String
    var favicon: NSImage?
    var isLoading: Bool
    /// The tab's own indicator state while it is shared with the agent.
    var sharing: IndicatorState?
}

@MainActor
protocol TabSidebarDelegate: AnyObject {
    func tabSidebar(_ sidebar: TabSidebarViewController, didSelect id: TabID)
    func tabSidebar(_ sidebar: TabSidebarViewController, didClose id: TabID)
    func tabSidebarDidRequestNewTab(_ sidebar: TabSidebarViewController)
}

/// The vertical tab list in the window's collapsible sidebar.
final class TabSidebarViewController: NSViewController {
    weak var delegate: TabSidebarDelegate?

    private var allItems: [TabListItem] = []
    private var workspaces = Workspaces()
    private let workspacePicker = NSPopUpButton()
    private var items: [TabListItem] = []
    private var selectedID: TabID?
    private let tableView = NSTableView()
    /// Set while the table's selection is being changed from the model.
    private var isSyncingSelection = false

    override func loadView() {
        let column = NSTableColumn(identifier: TabRowView.identifier)
        column.resizingMask = .autoresizingMask
        tableView.addTableColumn(column)
        tableView.headerView = nil
        tableView.style = .sourceList
        tableView.rowHeight = 30
        tableView.intercellSpacing = NSSize(width: 0, height: 2)
        tableView.allowsEmptySelection = false
        tableView.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        tableView.dataSource = self
        tableView.delegate = self
        tableView.target = self
        tableView.setAccessibilityLabel("Tabs")

        let scrollView = NSScrollView()
        scrollView.documentView = tableView
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false

        let newTabButton = NSButton(title: "New Tab", image: NSImage(systemSymbolName: "plus",
                                                                   accessibilityDescription: nil) ?? NSImage(),
                                    target: self, action: #selector(newTab))
        newTabButton.isBordered = false
        newTabButton.imagePosition = .imageLeading
        newTabButton.contentTintColor = .secondaryLabelColor
        newTabButton.alignment = .left
        newTabButton.toolTip = "New Tab (⌘T)"

        workspacePicker.target = self
        workspacePicker.action = #selector(chooseWorkspace)
        workspacePicker.setAccessibilityLabel("Agent workspace")
        workspacePicker.toolTip = "Filter tabs by agent. All tabs remain shared."
        workspacePicker.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let stack = NSStackView(views: [workspacePicker, scrollView])
        stack.detachesHiddenViews = false
        workspacePicker.isHidden = true
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 6
        let root = NSView()
        for view in [stack, newTabButton] as [NSView] {
            view.translatesAutoresizingMaskIntoConstraints = false
            root.addSubview(view)
        }
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: root.safeAreaLayoutGuide.topAnchor),
            stack.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            workspacePicker.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -20),
            scrollView.widthAnchor.constraint(equalTo: stack.widthAnchor),
            newTabButton.topAnchor.constraint(equalTo: stack.bottomAnchor, constant: 6),
            newTabButton.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 18),
            newTabButton.trailingAnchor.constraint(lessThanOrEqualTo: root.trailingAnchor, constant: -12),
            newTabButton.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -10),
        ])
        view = root
    }

    func update(items newItems: [TabListItem], selected: TabID?) {
        allItems = newItems
        let previous = workspaces.names
        let agents = Dictionary(uniqueKeysWithValues: newItems.compactMap { item in
            item.sharing?.agent.map { (item.id, $0) }
        })
        workspaces.update(agents: agents, selected: selected)
        if previous != workspaces.names {
            workspacePicker.removeAllItems()
            workspacePicker.addItem(withTitle: "All tabs")
            for name in workspaces.names {
                workspacePicker.addItem(withTitle: name)
                let image = NSImage(systemSymbolName: "circle.fill", accessibilityDescription: nil)
                let dot = newItems.first { $0.sharing?.agent == name }?.sharing?.dot
                let color = dot.flatMap(NSColor.init(css:)) ?? .controlAccentColor
                workspacePicker.lastItem?.image = image?.withSymbolConfiguration(.init(paletteColors: [color]))
            }
            workspacePicker.isHidden = workspaces.names.isEmpty
        }
        workspacePicker.selectItem(withTitle: workspaces.active ?? "All tabs")
        displayTabs(selected: selected)
    }

    @objc private func chooseWorkspace() {
        let name = workspacePicker.indexOfSelectedItem == 0 ? nil : workspacePicker.titleOfSelectedItem
        if let id = workspaces.choose(name, order: allItems.map(\.id)), id != selectedID {
            delegate?.tabSidebar(self, didSelect: id)
        } else {
            displayTabs(selected: selectedID)
        }
    }

    private func displayTabs(selected: TabID?) {
        let newItems = allItems.filter { workspaces.includes($0.id) }
        let structureChanged = newItems.map(\.id) != items.map(\.id)
        items = newItems
        selectedID = selected
        // Reloading moves the table's selection itself; that is not the user choosing a tab.
        isSyncingSelection = true
        defer { isSyncingSelection = false }
        if structureChanged {
            tableView.reloadData()
        } else {
            for (row, item) in items.enumerated() {
                (tableView.view(atColumn: 0, row: row, makeIfNecessary: false) as? TabRowView)?.item = item
            }
        }
        syncSelection()
    }

    private func syncSelection() {
        guard let selectedID, let row = items.firstIndex(where: { $0.id == selectedID }) else { return }
        guard tableView.selectedRow != row else { return }
        tableView.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        tableView.scrollRowToVisible(row)
    }

    @objc private func newTab() {
        delegate?.tabSidebarDidRequestNewTab(self)
    }
}

extension TabSidebarViewController: NSTableViewDataSource, NSTableViewDelegate {
    func numberOfRows(in tableView: NSTableView) -> Int {
        items.count
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let rowView = tableView.makeView(withIdentifier: TabRowView.identifier, owner: nil) as? TabRowView
            ?? TabRowView()
        let id = items[row].id
        rowView.item = items[row]
        rowView.onClose = { [weak self] in
            guard let self else { return }
            delegate?.tabSidebar(self, didClose: id)
        }
        return rowView
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        guard !isSyncingSelection, items.indices.contains(tableView.selectedRow) else { return }
        let id = items[tableView.selectedRow].id
        guard id != selectedID else { return }
        delegate?.tabSidebar(self, didSelect: id)
    }
}

/// One tab row: favicon or spinner, title, shared marker, close button on hover.
private final class TabRowView: NSTableCellView {
    static let identifier = NSUserInterfaceItemIdentifier("TabRow")

    var onClose: (() -> Void)?
    var item: TabListItem? {
        didSet { if item != oldValue { refresh() } }
    }

    private let iconView = NSImageView()
    private let spinner = NSProgressIndicator()
    private let titleField = NSTextField(labelWithString: "")
    private let sharedMark = SharedMarkView()
    private let closeButton: NSButton
    private var isHovered = false {
        didSet { if isHovered != oldValue { refreshHover() } }
    }

    init() {
        closeButton = NSButton(image: NSImage(systemSymbolName: "xmark", accessibilityDescription: "Close Tab")
            ?? NSImage(), target: nil, action: nil)
        super.init(frame: .zero)
        identifier = Self.identifier

        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        iconView.imageScaling = .scaleProportionallyUpOrDown
        titleField.lineBreakMode = .byTruncatingTail
        titleField.cell?.truncatesLastVisibleLine = true
        titleField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        closeButton.isBordered = false
        closeButton.symbolConfiguration = .init(pointSize: 9, weight: .semibold)
        closeButton.contentTintColor = .secondaryLabelColor
        closeButton.target = self
        closeButton.action = #selector(close)
        closeButton.toolTip = "Close Tab (⌘W)"
        closeButton.isHidden = true
        imageView = iconView
        textField = titleField

        for view in [iconView, spinner, titleField, sharedMark, closeButton] as [NSView] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addSubview(view)
        }
        NSLayoutConstraint.activate([
            iconView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 6),
            iconView.centerYAnchor.constraint(equalTo: centerYAnchor),
            iconView.widthAnchor.constraint(equalToConstant: 16),
            iconView.heightAnchor.constraint(equalToConstant: 16),
            spinner.centerXAnchor.constraint(equalTo: iconView.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: iconView.centerYAnchor),
            spinner.widthAnchor.constraint(equalToConstant: 16),
            spinner.heightAnchor.constraint(equalToConstant: 16),
            titleField.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 8),
            titleField.centerYAnchor.constraint(equalTo: centerYAnchor),
            sharedMark.leadingAnchor.constraint(equalTo: titleField.trailingAnchor, constant: 6),
            sharedMark.centerYAnchor.constraint(equalTo: centerYAnchor),
            sharedMark.widthAnchor.constraint(equalToConstant: 8),
            sharedMark.heightAnchor.constraint(equalToConstant: 8),
            closeButton.leadingAnchor.constraint(equalTo: sharedMark.trailingAnchor, constant: 6),
            closeButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6),
            closeButton.centerYAnchor.constraint(equalTo: centerYAnchor),
            closeButton.widthAnchor.constraint(equalToConstant: 16),
            closeButton.heightAnchor.constraint(equalToConstant: 16),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInActiveApp,
                                                              .inVisibleRect], owner: self))
    }

    override func mouseEntered(with event: NSEvent) { isHovered = true }
    override func mouseExited(with event: NSEvent) { isHovered = false }

    override func otherMouseUp(with event: NSEvent) {
        if event.buttonNumber == 2 { onClose?() } else { super.otherMouseUp(with: event) }
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        isHovered = false
    }

    @objc private func close() {
        onClose?()
    }

    private func refresh() {
        guard let item else { return }
        titleField.stringValue = item.title
        iconView.image = item.favicon ?? NSImage(systemSymbolName: "globe", accessibilityDescription: nil)
        iconView.contentTintColor = .secondaryLabelColor
        iconView.isHidden = item.isLoading
        if item.isLoading { spinner.startAnimation(nil) } else { spinner.stopAnimation(nil) }
        sharedMark.state = item.sharing
        sharedMark.isHidden = item.sharing == nil
        toolTip = item.sharing.map { "\(item.title)\n\($0.title)" } ?? item.title
        setAccessibilityLabel(item.sharing == nil ? item.title : "\(item.title), shared with loopin")
    }

    private func refreshHover() {
        closeButton.isHidden = !isHovered
    }
}

/// A dot in the agent's color: the activity dot when there is one, otherwise
/// the badge color.
private final class SharedMarkView: NSView {
    var state: IndicatorState? {
        didSet { if state != oldValue { needsDisplay = true } }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let state else { return }
        let color = state.dot.flatMap(NSColor.init(css:)) ?? NSColor(css: state.badgeColor) ?? .systemGreen
        let side = min(bounds.width, bounds.height)
        color.setFill()
        NSBezierPath(ovalIn: NSRect(x: bounds.midX - side / 2, y: bounds.midY - side / 2, width: side, height: side))
            .fill()
    }
}
