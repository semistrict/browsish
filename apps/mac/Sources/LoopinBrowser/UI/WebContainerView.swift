import AppKit
import WebKit

/// Shows the selected tab's web view. Background tabs stay out of the view
/// hierarchy (so WebKit treats them as hidden) but keep the viewport size, so
/// their pages lay out, and screenshot, as if they were visible.
final class WebContainerView: NSView {
    private var webViews: [WKWebView] = []
    private weak var selected: WKWebView?

    func update(webViews: [WKWebView], selected: WKWebView?) {
        self.webViews = webViews
        if self.selected !== selected {
            self.selected?.removeFromSuperview()
            self.selected = selected
        }
        if let selected, selected.superview !== self {
            selected.frame = bounds
            selected.autoresizingMask = [.width, .height]
            addSubview(selected)
        }
        sizeBackgroundViews()
    }

    override func layout() {
        super.layout()
        sizeBackgroundViews()
    }

    private func sizeBackgroundViews() {
        for webView in webViews where webView !== selected && webView.frame.size != bounds.size {
            webView.frame = bounds
        }
    }
}
