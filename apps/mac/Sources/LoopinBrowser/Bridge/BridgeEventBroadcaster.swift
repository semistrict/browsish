import LoopinBrowserCore
import OSLog
import WebKit

/// Delivers bridge events to the internal pages as
/// `window.__loopinHost.emit(event, payload)`, and turns browser changes
/// into the `tabs.*` events.
@MainActor
final class BridgeEventBroadcaster: BridgeEventSink {
    private static let log = Logger(subsystem: "com.semistrict.loopin.browser", category: "bridge")

    private let browser: Browser
    private var targets: [ObjectIdentifier: WeakWebView] = [:]
    private var browserObservation: ObservationToken?

    init(browser: Browser) {
        self.browser = browser
        browserObservation = browser.changes.add { [weak self] change in
            self?.forward(change)
        }
    }

    /// Starts delivering events to an internal page's web view.
    func register(_ webView: WKWebView) {
        targets[ObjectIdentifier(webView)] = WeakWebView(webView: webView)
    }

    func unregister(_ webView: WKWebView) {
        targets[ObjectIdentifier(webView)] = nil
    }

    func emit(_ event: BridgeEvent) {
        let body = """
            const host = window.__loopinHost;
            if (host && typeof host.emit === "function") host.emit(name, payload);
            """
        targets = targets.filter { $0.value.webView != nil }
        for target in targets.values {
            guard let webView = target.webView else { continue }
            webView.callAsyncJavaScript(
                body, arguments: ["name": event.name, "payload": event.payload.foundationObject], in: nil, in: .page)
            { result in
                if case .failure(let error) = result {
                    Self.log.error("emit \(event.name, privacy: .public) failed: \(error.localizedDescription)")
                }
            }
        }
    }

    private func forward(_ change: BrowserChange) {
        switch change {
        case .tabUpdated(let tabId, let tabChange):
            guard let (tab, window) = browser.tab(tabId) else { return }
            emit(.tabUpdated(tabId: tabId, change: tabChange, tab: browser.info(tab, in: window)))
        case .tabClosed(let tabId, _):
            emit(.tabRemoved(tabId: tabId))
        case .tabSelected(let tabId, _):
            emit(.tabActivated(tabId: tabId))
        case .windowOpened, .windowClosed, .tabOpened, .tabChromeChanged:
            break
        }
    }
}

private struct WeakWebView {
    weak var webView: WKWebView?
}
