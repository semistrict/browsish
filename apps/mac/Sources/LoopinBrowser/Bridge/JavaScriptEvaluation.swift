import LoopinBrowserCore
import WebKit

/// Runs an async function body in a web view's main frame (`callAsyncJavaScript`,
/// which awaits returned promises) and turns the outcome into JSON or a
/// readable `BridgeError`.
@MainActor
enum JavaScriptEvaluation {
    /// - Parameter context: names the target in error messages, e.g. "tab 3".
    static func callAsync(in webView: WKWebView, body: String, arguments: [String: JSONValue],
                          world: WKContentWorld, context: String) async throws -> JSONValue
    {
        try await withCheckedThrowingContinuation { continuation in
            start(in: webView, body: body, arguments: arguments, world: world, context: context) { result in
                continuation.resume(with: result)
            }
        }
    }

    /// Completion-handler form, for callers that must also be able to settle
    /// the call themselves (e.g. when its tab closes first).
    static func start(in webView: WKWebView, body: String, arguments: [String: JSONValue], world: WKContentWorld,
                      frame: WKFrameInfo? = nil, context: String,
                      completion: @escaping @MainActor (Result<JSONValue, BridgeError>) -> Void)
    {
        webView.callAsyncJavaScript(body, arguments: arguments.mapValues(\.foundationObject), in: frame, in: world) {
            result in
            switch result {
            case .success(let value):
                do {
                    completion(.success(try JSONValue(foundation: value)))
                } catch {
                    completion(.failure(BridgeError("The result in \(context) is not JSON-serializable: \(error)")))
                }
            case .failure(let error):
                completion(.failure(describe(error, context: context)))
            }
        }
    }

    static func describe(_ error: any Error, context: String) -> BridgeError {
        let nsError = error as NSError
        guard nsError.domain == WKError.errorDomain, let code = WKError.Code(rawValue: nsError.code) else {
            return BridgeError("JavaScript call in \(context) failed: \(nsError.localizedDescription)")
        }
        switch code {
        case .javaScriptExceptionOccurred:
            let message = nsError.userInfo["WKJavaScriptExceptionMessage"] as? String ?? nsError.localizedDescription
            // WebKit reports a pending async call whose document went away (navigation) this way.
            if message.contains("no longer reachable") {
                return BridgeError("Navigation interrupted the JavaScript call in \(context)")
            }
            return BridgeError("JavaScript exception in \(context): \(message)")
        case .javaScriptResultTypeIsUnsupported:
            return BridgeError("The result in \(context) is not JSON-serializable")
        case .javaScriptInvalidFrameTarget:
            return BridgeError("The frame targeted in \(context) no longer exists")
        case .webContentProcessTerminated, .webViewInvalidated:
            return BridgeError("The page in \(context) crashed or was closed during the JavaScript call")
        default:
            return BridgeError("JavaScript call in \(context) failed: \(nsError.localizedDescription)")
        }
    }
}
