import Foundation
import Testing
@testable import LoopinBrowserCore

// MARK: - Decoding

@Suite struct BridgeRequestDecodingTests {
    private func decode(_ method: String, _ params: JSONValue = [:]) throws -> BridgeRequest {
        try BridgeRequest(message: ["method": .string(method), "params": params])
    }

    private func message(_ body: () throws -> Any) -> String? {
        do {
            _ = try body()
            return nil
        } catch let error as BridgeError {
            return error.message
        } catch {
            return "unexpected \(error)"
        }
    }

    @Test func decodesEveryMethod() throws {
        #expect(try decode("storage.get", ["keys": ["a", "b"]]) == .storageGet(keys: ["a", "b"]))
        #expect(try decode("storage.set", ["items": ["a": 1]]) == .storageSet(items: ["a": 1]))
        #expect(try decode("storage.remove", ["keys": ["a"]]) == .storageRemove(keys: ["a"]))
        #expect(try decode("tabs.sessionId") == .tabsSessionId)
        #expect(try decode("tabs.list") == .tabsList)
        #expect(try BridgeRequest(message: ["method": "tabs.list"]) == .tabsList)
        #expect(try decode("tabs.get", ["tabId": 3]) == .tabsGet(tabId: 3))
        #expect(try decode("tabs.active") == .tabsActive)
        #expect(try decode("tabs.create", ["url": "https://a.test"]) == .tabsCreate(url: "https://a.test", active: true))
        #expect(try decode("tabs.create", ["url": "https://a.test", "active": false])
            == .tabsCreate(url: "https://a.test", active: false))
        #expect(try decode("tabs.navigate", ["tabId": 1, "url": "https://b.test"])
            == .tabsNavigate(tabId: 1, url: "https://b.test"))
        #expect(try decode("tabs.activate", ["tabId": 2]) == .tabsActivate(tabId: 2))
        #expect(try decode("tabs.frames", ["tabId": 2]) == .tabsFrames(tabId: 2))
        #expect(try decode("tabs.evaluate", ["tabId": 1, "body": "return x", "args": ["x": 1]])
            == .tabsEvaluate(tabId: 1, body: "return x", args: ["x": 1], frameId: nil))
        #expect(try decode("tabs.evaluate", ["tabId": 1, "body": "return x", "args": ["x": 1], "frameId": 3])
            == .tabsEvaluate(tabId: 1, body: "return x", args: ["x": 1], frameId: 3))
        #expect(try decode("tabs.evaluate", ["tabId": 1, "body": "return 1"])
            == .tabsEvaluate(tabId: 1, body: "return 1", args: [:], frameId: nil))
        #expect(try decode("tabs.screenshot", ["tabId": 1, "format": "jpeg", "quality": 80])
            == .tabsScreenshot(tabId: 1, format: .jpeg, quality: 80))
        #expect(try decode("indicator.set", ["tabId": nil, "state": nil]) == .indicatorSet(tabId: nil, state: nil))
        #expect(try decode("indicator.set", [
            "tabId": 4,
            "state": ["dot": "#a855f7", "badgeText": "ACT", "badgeColor": "#7c3aed", "title": "t", "pulsePhase": 1,
                      "agent": "frontend"],
        ]) == .indicatorSet(tabId: 4, state: IndicatorState(dot: "#a855f7", badgeText: "ACT", badgeColor: "#7c3aed",
                                                             title: "t", pulsePhase: 1, agent: "frontend")))
        #expect(try decode("core.request", ["request": ["type": "ping"]]) == .coreRequest(request: ["type": "ping"]))
        #expect(try decode("clipboard.writeText", ["text": "hi"]) == .clipboardWriteText(text: "hi"))
        #expect(try decode("popup.close") == .popupClose)
    }

    @Test func methodNamesRoundTrip() throws {
        let samples: [BridgeRequest] = [
            .storageGet(keys: []), .storageSet(items: [:]), .storageRemove(keys: []), .tabsSessionId, .tabsList,
            .tabsGet(tabId: 1), .tabsActive, .tabsCreate(url: "", active: true), .tabsNavigate(tabId: 1, url: ""),
            .tabsActivate(tabId: 1), .tabsFrames(tabId: 1), .tabsEvaluate(tabId: 1, body: "", args: [:], frameId: nil),
            .tabsScreenshot(tabId: 1, format: .png, quality: nil), .indicatorSet(tabId: nil, state: nil),
            .coreRequest(request: nil), .clipboardWriteText(text: ""), .popupClose,
        ]
        #expect(Set(samples.map(\.method)).count == samples.count)
    }

    @Test func readableErrors() {
        #expect(message { try BridgeRequest(message: "nope") }
            == "Bridge message must be an object of the form { method, params }")
        #expect(message { try BridgeRequest(message: ["params": [:]]) } == "Bridge message is missing a string \"method\"")
        #expect(message { try decode("tabs.close", ["tabId": 1]) } == "Unknown bridge method \"tabs.close\"")
        #expect(message { try decode("tabs.get") } == "tabs.get: missing required param \"tabId\"")
        #expect(message { try decode("tabs.get", ["tabId": 1.5]) } == "tabs.get: param \"tabId\" must be an integer tab id")
        #expect(message { try decode("storage.get", ["keys": ["a", 1]]) }
            == "storage.get: param \"keys\" must be an array of strings")
        #expect(message { try decode("tabs.evaluate", ["tabId": 1]) } == "tabs.evaluate: missing required param \"body\"")
        #expect(message { try decode("tabs.screenshot", ["tabId": 1, "format": "gif"]) }
            == "tabs.screenshot: param \"format\" must be \"png\" or \"jpeg\"")
        #expect(message { try decode("indicator.set", ["tabId": nil, "state": ["badgeText": "x"]]) }
            == "indicator.set state: missing required param \"badgeColor\"")
        #expect(message { try decode("core.request") } == "core.request: missing required param \"request\"")
    }

    @Test func navigationTargets() throws {
        #expect(try NavigationTarget.validate("https://a.test/x").host == "a.test")
        #expect(try NavigationTarget.validate("about:blank").absoluteString == "about:blank")
        for bad in ["javascript:alert(1)", "loopin://app/agent.html", "file:///etc/passwd", "https://", "nope"] {
            #expect(throws: BridgeError.self) { try NavigationTarget.validate(bad) }
        }
    }
}

// MARK: - JSON

@Suite struct JSONValueTests {
    @Test func foundationRoundTrip() throws {
        let value: JSONValue = ["s": "x", "n": 2.5, "b": true, "z": nil, "a": [1, false, ["k": "v"]]]
        #expect(try JSONValue(foundation: value.foundationObject) == value)
    }

    @Test func distinguishesBooleansFromNumbers() throws {
        #expect(try JSONValue(foundation: NSNumber(value: true)) == .bool(true))
        #expect(try JSONValue(foundation: NSNumber(value: 1)) == .number(1))
        #expect(try JSONValue(foundation: nil) == .null)
    }

    /// `callAsyncJavaScript` reports a body that returns `undefined` as an empty Optional boxed in `Any`.
    @Test func boxedEmptyOptionalIsNull() throws {
        let undefined: Any = Optional<Any>.none as Any
        #expect(try JSONValue(foundation: undefined) == .null)
        let boxedString: Any = Optional<Any>.some("x") as Any
        #expect(try JSONValue(foundation: boxedString) == "x")
    }

    @Test func rejectsNonJSON() {
        #expect(throws: JSONValue.FoundationConversionError.self) { try JSONValue(foundation: NSObject()) }
    }

    @Test func codableRoundTrip() throws {
        let value: JSONValue = ["a": [1, "two", nil, true]]
        let data = try JSONEncoder().encode(value)
        #expect(try JSONDecoder().decode(JSONValue.self, from: data) == value)
    }

    @Test func eventPayloads() {
        let tab = TabInfo(tabId: 3, windowId: 1, url: "https://a.test/", title: "A", favIconUrl: nil, status: .loading,
                          active: true)
        #expect(BridgeEvent.tabUpdated(tabId: 3, change: TabChange(status: .loading), tab: tab).payload == [
            "tabId": 3, "changeInfo": ["status": "loading"],
            "tab": ["tabId": 3, "windowId": 1, "url": "https://a.test/", "title": "A", "status": "loading",
                    "active": true],
        ])
        #expect(BridgeEvent.tabRemoved(tabId: 3).name == "tabs.removed")
        #expect(BridgeEvent.tabActivated(tabId: 3).payload == ["tabId": 3])
        #expect(BridgeEvent.storageChanged(keys: ["a"]).payload == ["keys": ["a"]])
    }
}

// MARK: - Routing

@MainActor
private final class FakeServices: TabsService, IndicatorService, AgentCoreService, PopupService, ClipboardService,
    BridgeEventSink
{
    var tabs: [TabInfo] = [
        TabInfo(tabId: 1, windowId: 1, url: "https://a.test/", title: "A", favIconUrl: nil, status: .complete,
                active: true),
    ]
    var events: [BridgeEvent] = []
    var indicators: [(TabID?, IndicatorState?)] = []
    var coreCalls: [JSONValue] = []
    var clipboard: [String] = []
    var popupClosed = 0
    let sessionId = "launch-1"
    var navigated: [(TabID, URL)] = []

    func list() -> [TabInfo] { tabs }
    func info(_ tabId: TabID) throws -> TabInfo {
        guard let tab = tabs.first(where: { $0.tabId == tabId }) else { throw BridgeError.noTab(tabId) }
        return tab
    }
    func active() -> TabInfo? { tabs.first(where: \.active) }
    func create(url: URL, active: Bool) -> TabInfo {
        let tab = TabInfo(tabId: tabs.count + 1, windowId: 1, url: url.absoluteString, title: "", favIconUrl: nil,
                          status: .loading, active: active)
        tabs.append(tab)
        return tab
    }
    func navigate(_ tabId: TabID, to url: URL) throws {
        _ = try info(tabId)
        navigated.append((tabId, url))
    }
    func activate(_ tabId: TabID) throws { _ = try info(tabId) }
    func frames(_ tabId: TabID) throws -> [Int] {
        _ = try info(tabId)
        return [0, 1]
    }
    func evaluate(_ tabId: TabID, body: String, args: [String: JSONValue], frameId: Int?) async throws -> JSONValue {
        _ = try info(tabId)
        return ["body": .string(body), "args": .object(args)]
    }
    func screenshot(_ tabId: TabID, format: ScreenshotFormat, quality: Double?) async throws -> String {
        _ = try info(tabId)
        return "BASE64"
    }
    func setIndicator(_ state: IndicatorState?, for tabId: TabID?) throws { indicators.append((tabId, state)) }
    func handleRequest(_ request: JSONValue) async throws -> JSONValue {
        coreCalls.append(request)
        return ["ok": true]
    }
    func writeText(_ text: String) { clipboard.append(text) }
    func closePopup() { popupClosed += 1 }
    func emit(_ event: BridgeEvent) { events.append(event) }
}

@MainActor
@Suite struct BridgeRouterTests {
    private let services = FakeServices()
    private let router: BridgeRouter

    init() {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("loopin-router-\(UUID()).json")
        router = BridgeRouter(storage: KeyValueStore(fileURL: file), tabs: services, indicator: services,
                              core: services, popup: services, clipboard: services, events: services)
    }

    private func call(_ method: String, _ params: JSONValue = [:], from client: BridgeClient = .agent) async throws
        -> JSONValue
    {
        try await router.handle(message: ["method": .string(method), "params": params], from: client)
    }

    @Test func storageEmitsChangedKeysOnly() async throws {
        _ = try await call("storage.set", ["items": ["a": 1, "b": 2]])
        _ = try await call("storage.set", ["items": ["a": 1]])
        _ = try await call("storage.remove", ["keys": ["b", "zzz"]])
        #expect(try await call("storage.get", ["keys": ["a", "b"]]) == ["a": 1])
        #expect(services.events == [.storageChanged(keys: ["a", "b"]), .storageChanged(keys: ["b"])])
    }

    @Test func tabs() async throws {
        #expect(try await call("tabs.sessionId") == "launch-1")
        #expect(try await call("tabs.list").arrayValue?.count == 1)
        #expect(try await call("tabs.active")["tabId"] == 1)
        let created = try await call("tabs.create", ["url": "https://b.test/", "active": false])
        #expect(created["tabId"] == 2 && created["active"] == false)
        _ = try await call("tabs.navigate", ["tabId": 2, "url": "https://c.test/"])
        #expect(services.navigated.map(\.1.absoluteString) == ["https://c.test/"])
        #expect(try await call("tabs.evaluate", ["tabId": 1, "body": "return x", "args": ["x": 1]])
            == ["body": "return x", "args": ["x": 1]])
        #expect(try await call("tabs.screenshot", ["tabId": 1, "format": "png"]) == ["base64": "BASE64"])
    }

    @Test func unknownTabMessage() async {
        await #expect(throws: BridgeError("No tab with id 9")) { try await call("tabs.get", ["tabId": 9]) }
        await #expect(throws: BridgeError("No tab with id 9")) {
            try await call("tabs.evaluate", ["tabId": 9, "body": ""])
        }
    }

    @Test func refusesUnsafeURLsAndBadQuality() async {
        await #expect(throws: BridgeError.self) { try await call("tabs.create", ["url": "javascript:1"]) }
        await #expect(throws: BridgeError.self) {
            try await call("tabs.screenshot", ["tabId": 1, "format": "jpeg", "quality": 150])
        }
    }

    @Test func coreRequestIsPopupOnly() async throws {
        await #expect(throws: BridgeError("core.request is only available to the popup")) {
            try await call("core.request", ["request": ["type": "ping"]], from: .agent)
        }
        #expect(try await call("core.request", ["request": ["type": "ping"]], from: .popup) == ["ok": true])
        #expect(services.coreCalls == [["type": "ping"]])
    }

    @Test func clipboardIsPopupOnly() async throws {
        await #expect(throws: BridgeError("clipboard.writeText is only available to the popup")) {
            try await call("clipboard.writeText", ["text": "x"], from: .agent)
        }
        #expect(try await call("clipboard.writeText", ["text": "share link"], from: .popup) == nil)
        #expect(services.clipboard == ["share link"])
    }

    @Test func indicatorAndPopup() async throws {
        _ = try await call("indicator.set", ["tabId": nil, "state": nil])
        _ = try await call("popup.close", from: .popup)
        #expect(services.indicators.count == 1 && services.indicators[0].0 == nil && services.indicators[0].1 == nil)
        #expect(services.popupClosed == 1)
    }
}
