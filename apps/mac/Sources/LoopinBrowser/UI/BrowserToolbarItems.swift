import AppKit

/// The browser window's toolbar items: the sidebar toggle (system item, over
/// the sidebar), then over the content back, forward, reload/stop, the address
/// bar and the loopin button.
@MainActor
final class BrowserToolbarItems: NSObject, NSToolbarDelegate {
    let backButton = BrowserToolbarItems.symbolButton("chevron.backward", label: "Back", tip: "Go back (⌘[)")
    let forwardButton = BrowserToolbarItems.symbolButton("chevron.forward", label: "Forward", tip: "Go forward (⌘])")
    let reloadButton = BrowserToolbarItems.symbolButton("arrow.clockwise", label: "Reload", tip: "Reload (⌘R)")
    let loopinButton: NSButton
    /// The loopin toolbar item once the toolbar has created it (the popover's anchor).
    private(set) var loopinItem: NSToolbarItem?
    private let addressField: AddressField

    private static let back = NSToolbarItem.Identifier("back")
    private static let forward = NSToolbarItem.Identifier("forward")
    private static let reload = NSToolbarItem.Identifier("reload")
    private static let address = NSToolbarItem.Identifier("address")
    private static let loopin = NSToolbarItem.Identifier("loopin")

    init(addressField: AddressField) {
        self.addressField = addressField
        loopinButton = NSButton(image: IndicatorArtwork.toolbarImage(for: nil), target: nil, action: nil)
        loopinButton.bezelStyle = .toolbar
        loopinButton.imagePosition = .imageOnly
        loopinButton.setAccessibilityLabel("loopin")
        super.init()
    }

    func showLoading(_ loading: Bool) {
        let name = loading ? "xmark" : "arrow.clockwise"
        reloadButton.image = NSImage(systemSymbolName: name, accessibilityDescription: loading ? "Stop" : "Reload")
        reloadButton.toolTip = loading ? "Stop loading" : "Reload (⌘R)"
    }

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [.toggleSidebar, .sidebarTrackingSeparator, Self.back, Self.forward, Self.reload, Self.address, Self.loopin]
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        toolbarDefaultItemIdentifiers(toolbar)
    }

    func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier identifier: NSToolbarItem.Identifier,
                 willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem?
    {
        let item = NSToolbarItem(itemIdentifier: identifier)
        item.autovalidates = false
        switch identifier {
        case Self.back: configure(item, view: backButton, label: "Back")
        case Self.forward: configure(item, view: forwardButton, label: "Forward")
        case Self.reload: configure(item, view: reloadButton, label: "Reload")
        case Self.loopin:
            configure(item, view: loopinButton, label: "loopin")
            item.visibilityPriority = .high
            loopinItem = item
        case Self.address:
            configure(item, view: addressField, label: "Address")
            item.visibilityPriority = .high
            // A flexible range lets the toolbar give the field all the spare width.
            addressField.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                addressField.widthAnchor.constraint(greaterThanOrEqualToConstant: 200),
                addressField.widthAnchor.constraint(lessThanOrEqualToConstant: 1400),
            ])
        default: return nil
        }
        return item
    }

    private func configure(_ item: NSToolbarItem, view: NSView, label: String) {
        item.view = view
        item.label = label
        item.paletteLabel = label
    }

    private static func symbolButton(_ symbol: String, label: String, tip: String) -> NSButton {
        let button = NSButton(image: NSImage(systemSymbolName: symbol, accessibilityDescription: label) ?? NSImage(),
                              target: nil, action: nil)
        button.bezelStyle = .toolbar
        button.imagePosition = .imageOnly
        button.toolTip = tip
        return button
    }
}
