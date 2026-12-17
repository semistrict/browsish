import LoopinBrowserCore
import WebKit

/// Receives `window.webkit.messageHandlers.loopinHost.postMessage({method, params})`
/// from one internal page and replies through the promise it returns.
///
/// Registered only on internal web views, and additionally refuses messages
/// from any frame that is not an internal main frame (an internal page could
/// embed web content in an iframe).
final class BridgeMessageHandler: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "loopinHost"

    private let client: BridgeClient
    private weak var router: BridgeRouter?

    init(client: BridgeClient, router: BridgeRouter) {
        self.client = client
        self.router = router
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) async -> (Any?, String?)
    {
        guard message.frameInfo.isMainFrame, InternalScheme.isInternal(message.frameInfo.securityOrigin) else {
            return (nil, "loopinHost is only available to loopin's internal pages")
        }
        guard let router else {
            return (nil, "loopin is shutting down")
        }
        do {
            let body = try JSONValue(foundation: message.body)
            let result = try await router.handle(message: body, from: client)
            return (result.foundationObject, nil)
        } catch let error as BridgeError {
            return (nil, error.message)
        } catch {
            return (nil, String(describing: error))
        }
    }
}
