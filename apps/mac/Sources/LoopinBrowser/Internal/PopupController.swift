import AppKit
import LoopinBrowserCore
import WebKit

/// The loopin popover hosting `popup.html`. Like an extension popup, the page
/// is loaded fresh each time the popover opens and discarded when it closes.
@MainActor
final class PopupController: NSObject, PopupService {
    static let defaultSize = NSSize(width: 320, height: 420)
    /// Taller pages scroll inside the popover.
    static let maxHeight: CGFloat = 640
    private static let sizeHandlerName = "loopinPopupSize"

    private let factory: InternalPageFactory
    private let broadcaster: BridgeEventBroadcaster
    /// Set once the router exists (the router itself depends on this controller).
    weak var router: BridgeRouter?

    /// Announced after the popover closes and its page is discarded.
    let closes = Observers<Void>()

    private var popover: NSPopover?
    private(set) var webView: WKWebView?
    private let sizeObserver = PopupSizeObserver()

    init(factory: InternalPageFactory, broadcaster: BridgeEventBroadcaster) {
        self.factory = factory
        self.broadcaster = broadcaster
        super.init()
        sizeObserver.onSize = { [weak self] size in self?.resize(to: size) }
    }

    var isShown: Bool { popover?.isShown ?? false }

    func toggle(relativeTo anchor: NSToolbarItem) {
        if isShown {
            closePopup()
        } else {
            show(relativeTo: anchor)
        }
    }

    /// Shows the popover under a toolbar item (also works when the item sits
    /// in the toolbar's overflow menu).
    func show(relativeTo anchor: NSToolbarItem) {
        guard !isShown, let router else { return }
        let webView = factory.makeWebView(for: .popup, router: router) { configuration in
            sizeObserver.install(in: configuration.userContentController, handlerName: Self.sizeHandlerName)
        }
        webView.setValue(false, forKey: "drawsBackground")
        let controller = NSViewController()
        controller.view = webView
        controller.preferredContentSize = Self.defaultSize

        let popover = NSPopover()
        popover.behavior = .transient
        popover.animates = true
        popover.contentViewController = controller
        popover.delegate = self

        self.popover = popover
        self.webView = webView
        broadcaster.register(webView)
        factory.load(.popup, in: webView)
        popover.show(relativeTo: anchor)
    }

    func closePopup() {
        popover?.performClose(nil)
    }

    /// Fits the popover to its page. NSPopover sizes itself from its content view controller's
    /// `preferredContentSize` (setting `contentSize` alone is overridden by it).
    private func resize(to size: NSSize) {
        guard let controller = popover?.contentViewController else { return }
        let width = max(Self.defaultSize.width, min(size.width, 600))
        let height = max(120, min(size.height, Self.maxHeight))
        controller.preferredContentSize = NSSize(width: width, height: height)
    }

    private func tearDown() {
        if let webView {
            broadcaster.unregister(webView)
            webView.configuration.userContentController.removeAllScriptMessageHandlers()
        }
        webView = nil
        popover = nil
    }
}

extension PopupController: NSPopoverDelegate {
    func popoverDidClose(_ notification: Notification) {
        tearDown()
        closes.notify(())
    }
}

/// Reports the popup document's content size so the popover can fit it, as
/// Chrome sizes extension popups to their content.
@MainActor
private final class PopupSizeObserver: NSObject, WKScriptMessageHandler {
    var onSize: ((NSSize) -> Void)?

    func install(in userContentController: WKUserContentController, handlerName: String) {
        let source = """
            (() => {
              const post = () => {
                const body = document.body;
                if (!body) return;
                const style = getComputedStyle(body);
                const height = body.getBoundingClientRect().height
                  + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
                window.webkit.messageHandlers.\(handlerName).postMessage({
                  width: Math.ceil(document.documentElement.scrollWidth),
                  height: Math.ceil(height),
                });
              };
              // The popup's size changes only when its DOM does or a resource (image, font,
              // stylesheet) arrives, so it is measured then. A ResizeObserver would also do, but
              // resizing the popover from its callback makes WebKit report "ResizeObserver loop
              // completed with undelivered notifications" errors into the page.
              const start = () => {
                new MutationObserver(post).observe(document.documentElement,
                  { subtree: true, childList: true, attributes: true, characterData: true });
                addEventListener("load", post, true);
                document.fonts.addEventListener("loadingdone", post);
                post();
              };
              if (document.body) start(); else addEventListener("DOMContentLoaded", start);
            })();
            """
        userContentController.addUserScript(WKUserScript(
            source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: ContentWorlds.browser))
        userContentController.add(self, contentWorld: ContentWorlds.browser, name: handlerName)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let width = body["width"] as? Double,
              let height = body["height"] as? Double
        else { return }
        onSize?(NSSize(width: width, height: height))
    }
}
