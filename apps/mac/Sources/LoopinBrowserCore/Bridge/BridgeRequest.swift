/// A bridge failure. Its message rejects the caller's promise verbatim, so it
/// must read well on its own.
public struct BridgeError: Error, Equatable, CustomStringConvertible, Sendable {
    public var message: String

    public init(_ message: String) {
        self.message = message
    }

    public var description: String { message }

    public static func noTab(_ tabId: TabID) -> BridgeError {
        BridgeError("No tab with id \(tabId)")
    }
}

/// Which internal page sent a request.
public enum BridgeClient: String, Sendable {
    case agent
    case popup
}

public enum ScreenshotFormat: String, Sendable {
    case png
    case jpeg
}

/// A decoded `{ method, params }` call (the method map in host-bridge.ts).
public enum BridgeRequest: Sendable, Equatable {
    case storageGet(keys: [String])
    case storageSet(items: [String: JSONValue])
    case storageRemove(keys: [String])
    case tabsSessionId
    case tabsList
    case tabsGet(tabId: TabID)
    case tabsActive
    case tabsCreate(url: String, active: Bool)
    case tabsNavigate(tabId: TabID, url: String)
    case tabsActivate(tabId: TabID)
    case tabsFrames(tabId: TabID)
    case tabsEvaluate(tabId: TabID, body: String, args: [String: JSONValue], frameId: Int? = nil)
    case tabsScreenshot(tabId: TabID, format: ScreenshotFormat, quality: Double?)
    case indicatorSet(tabId: TabID?, state: IndicatorState?)
    case coreRequest(request: JSONValue)
    case clipboardWriteText(text: String)
    case popupClose

    public var method: String {
        switch self {
        case .storageGet: "storage.get"
        case .storageSet: "storage.set"
        case .storageRemove: "storage.remove"
        case .tabsSessionId: "tabs.sessionId"
        case .tabsList: "tabs.list"
        case .tabsGet: "tabs.get"
        case .tabsActive: "tabs.active"
        case .tabsCreate: "tabs.create"
        case .tabsNavigate: "tabs.navigate"
        case .tabsActivate: "tabs.activate"
        case .tabsFrames: "tabs.frames"
        case .tabsEvaluate: "tabs.evaluate"
        case .tabsScreenshot: "tabs.screenshot"
        case .indicatorSet: "indicator.set"
        case .coreRequest: "core.request"
        case .clipboardWriteText: "clipboard.writeText"
        case .popupClose: "popup.close"
        }
    }

    /// Decodes a message body. Throws a `BridgeError` naming the offending field.
    public init(message: JSONValue) throws {
        guard let envelope = message.objectValue else {
            throw BridgeError("Bridge message must be an object of the form { method, params }")
        }
        guard let method = envelope["method"]?.stringValue else {
            throw BridgeError("Bridge message is missing a string \"method\"")
        }
        let params = Params(method: method, value: envelope["params"] ?? .null)

        switch method {
        case "storage.get":
            self = .storageGet(keys: try params.stringArray("keys"))
        case "storage.set":
            self = .storageSet(items: try params.object("items"))
        case "storage.remove":
            self = .storageRemove(keys: try params.stringArray("keys"))
        case "tabs.sessionId":
            self = .tabsSessionId
        case "tabs.list":
            self = .tabsList
        case "tabs.get":
            self = .tabsGet(tabId: try params.tabId("tabId"))
        case "tabs.active":
            self = .tabsActive
        case "tabs.create":
            self = .tabsCreate(url: try params.string("url"), active: try params.optionalBool("active") ?? true)
        case "tabs.navigate":
            self = .tabsNavigate(tabId: try params.tabId("tabId"), url: try params.string("url"))
        case "tabs.activate":
            self = .tabsActivate(tabId: try params.tabId("tabId"))
        case "tabs.frames":
            self = .tabsFrames(tabId: try params.tabId("tabId"))
        case "tabs.evaluate":
            self = .tabsEvaluate(tabId: try params.tabId("tabId"), body: try params.string("body"),
                                 args: try params.optionalObject("args") ?? [:],
                                 frameId: try params.optionalInt("frameId"))
        case "tabs.screenshot":
            let formatName = try params.string("format")
            guard let format = ScreenshotFormat(rawValue: formatName) else {
                throw params.invalid("format", expected: "\"png\" or \"jpeg\"")
            }
            self = .tabsScreenshot(tabId: try params.tabId("tabId"), format: format,
                                   quality: try params.optionalNumber("quality"))
        case "indicator.set":
            self = .indicatorSet(tabId: try params.optionalTabId("tabId"), state: try params.indicatorState("state"))
        case "core.request":
            guard let request = params.field("request") else { throw params.missing("request") }
            self = .coreRequest(request: request)
        case "clipboard.writeText":
            self = .clipboardWriteText(text: try params.string("text"))
        case "popup.close":
            self = .popupClose
        default:
            throw BridgeError("Unknown bridge method \"\(method)\"")
        }
    }
}

/// Typed access to a method's `params` object with uniform error messages.
private struct Params {
    let method: String
    let value: JSONValue

    func field(_ name: String) -> JSONValue? {
        guard let value = value.objectValue?[name], !value.isNull else { return nil }
        return value
    }

    func missing(_ name: String) -> BridgeError {
        BridgeError("\(method): missing required param \"\(name)\"")
    }

    func invalid(_ name: String, expected: String) -> BridgeError {
        BridgeError("\(method): param \"\(name)\" must be \(expected)")
    }

    func string(_ name: String) throws -> String {
        guard let field = field(name) else { throw missing(name) }
        guard let string = field.stringValue else { throw invalid(name, expected: "a string") }
        return string
    }

    func optionalBool(_ name: String) throws -> Bool? {
        guard let field = field(name) else { return nil }
        guard let bool = field.boolValue else { throw invalid(name, expected: "a boolean") }
        return bool
    }

    func optionalNumber(_ name: String) throws -> Double? {
        guard let field = field(name) else { return nil }
        guard let number = field.numberValue else { throw invalid(name, expected: "a number") }
        return number
    }

    func optionalInt(_ name: String) throws -> Int? {
        guard let field = field(name) else { return nil }
        guard let number = field.numberValue, number.rounded() == number, let id = Int(exactly: number) else {
            throw invalid(name, expected: "an integer")
        }
        return id
    }

    func tabId(_ name: String) throws -> TabID {
        guard let id = try optionalTabId(name) else { throw missing(name) }
        return id
    }

    func optionalTabId(_ name: String) throws -> TabID? {
        guard let field = field(name) else { return nil }
        guard let number = field.numberValue, number.rounded() == number, let id = TabID(exactly: number) else {
            throw invalid(name, expected: "an integer tab id")
        }
        return id
    }

    func stringArray(_ name: String) throws -> [String] {
        guard let field = field(name) else { throw missing(name) }
        guard let array = field.arrayValue else { throw invalid(name, expected: "an array of strings") }
        return try array.map { element in
            guard let string = element.stringValue else { throw invalid(name, expected: "an array of strings") }
            return string
        }
    }

    func object(_ name: String) throws -> [String: JSONValue] {
        guard let object = try optionalObject(name) else { throw missing(name) }
        return object
    }

    func optionalObject(_ name: String) throws -> [String: JSONValue]? {
        guard let field = field(name) else { return nil }
        guard let object = field.objectValue else { throw invalid(name, expected: "an object") }
        return object
    }

    func indicatorState(_ name: String) throws -> IndicatorState? {
        guard let field = field(name) else { return nil }
        guard let object = field.objectValue else { throw invalid(name, expected: "an indicator state object or null") }
        let state = Params(method: "\(method) \(name)", value: .object(object))
        let dot: String?
        if let dotValue = state.field("dot") {
            guard let string = dotValue.stringValue else { throw state.invalid("dot", expected: "a color string or null") }
            dot = string
        } else {
            dot = nil
        }
        let phase = try state.optionalNumber("pulsePhase") ?? 0
        return IndicatorState(dot: dot, badgeText: try state.string("badgeText"),
                              badgeColor: try state.string("badgeColor"), title: try state.string("title"),
                              pulsePhase: Int(exactly: phase.rounded()) ?? 0, agent: state.field("agent")?.stringValue)
    }
}
