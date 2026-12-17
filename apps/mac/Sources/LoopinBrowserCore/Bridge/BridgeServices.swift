import Foundation

/// Browsing-tab operations the bridge exposes. Unknown ids throw `BridgeError.noTab`.
@MainActor
public protocol TabsService: AnyObject {
    /// Identifies this run of the app: tab ids start over on every launch.
    var sessionId: String { get }
    func list() -> [TabInfo]
    func info(_ tabId: TabID) throws -> TabInfo
    func active() -> TabInfo?
    func create(url: URL, active: Bool) -> TabInfo
    func navigate(_ tabId: TabID, to url: URL) throws
    /// Selects the tab and brings its window forward.
    func activate(_ tabId: TabID) throws
    /// Known frame IDs for `tabId`, always starting with `0` for the main frame.
    func frames(_ tabId: TabID) throws -> [Int]
    /// Runs `body` as an async function in the page world of `frameId` (`nil` or `0` = main frame).
    func evaluate(_ tabId: TabID, body: String, args: [String: JSONValue], frameId: Int?) async throws -> JSONValue
    /// Base64 image data of the tab's visible viewport.
    func screenshot(_ tabId: TabID, format: ScreenshotFormat, quality: Double?) async throws -> String
}

@MainActor
public protocol IndicatorService: AnyObject {
    /// `tabId == nil` sets the global state; `state == nil` clears.
    func setIndicator(_ state: IndicatorState?, for tabId: TabID?) throws
}

/// The agent core running in the hidden agent view.
@MainActor
public protocol AgentCoreService: AnyObject {
    /// Awaits `window.__loopinCore.handleRequest(request)` in the agent view.
    func handleRequest(_ request: JSONValue) async throws -> JSONValue
}

@MainActor
public protocol PopupService: AnyObject {
    func closePopup()
}

@MainActor
public protocol ClipboardService: AnyObject {
    /// Replaces the general pasteboard's contents with `text`.
    func writeText(_ text: String)
}

/// Delivers events to every internal page.
@MainActor
public protocol BridgeEventSink: AnyObject {
    func emit(_ event: BridgeEvent)
}

/// URLs the agent may open or navigate tabs to.
public enum NavigationTarget {
    public static func validate(_ string: String) throws -> URL {
        guard let url = URL(string: string), let scheme = url.scheme?.lowercased() else {
            throw BridgeError("Invalid URL \"\(string)\": an absolute http(s) URL is required")
        }
        switch scheme {
        case "http", "https":
            guard url.host?.isEmpty == false else { throw BridgeError("Invalid URL \"\(string)\": missing host") }
            return url
        case "about" where url.absoluteString == "about:blank":
            return url
        default:
            throw BridgeError("Refusing to open \"\(string)\": only http, https and about:blank URLs are allowed")
        }
    }
}
