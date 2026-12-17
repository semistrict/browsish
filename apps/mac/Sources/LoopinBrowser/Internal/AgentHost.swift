import LoopinBrowserCore
import WebKit

/// The hidden web view running the agent core (`agent.html`) for the whole
/// app lifetime.
@MainActor
final class AgentHost: AgentCoreService {
    private(set) var webView: WKWebView?

    /// Creates and loads the agent page. Call once, after the router exists.
    func start(factory: InternalPageFactory, router: BridgeRouter) {
        precondition(webView == nil, "agent already started")
        let webView = factory.makeWebView(for: .agent, router: router) { configuration in
            // Never throttle or suspend the agent: it holds the service WebSocket
            // and must answer commands while it has no window.
            configuration.preferences.inactiveSchedulingPolicy = .none
        }
        self.webView = webView
        factory.load(.agent, in: webView)
    }

    func handleRequest(_ request: JSONValue) async throws -> JSONValue {
        guard let webView else { throw BridgeError("The agent core has not started") }
        let body = """
            const core = window.__loopinCore;
            if (!core || typeof core.handleRequest !== "function") {
              throw new Error("The agent core is not ready");
            }
            return await core.handleRequest(request);
            """
        return try await JavaScriptEvaluation.callAsync(
            in: webView, body: body, arguments: ["request": request], world: .page, context: "the agent core")
    }
}
