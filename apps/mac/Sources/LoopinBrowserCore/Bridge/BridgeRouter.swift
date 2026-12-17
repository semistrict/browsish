import Foundation

/// Executes bridge calls from the internal pages against the browser's services.
@MainActor
public final class BridgeRouter {
    private let storage: KeyValueStore
    private let tabs: TabsService
    private let indicator: IndicatorService
    private let core: AgentCoreService
    private let popup: PopupService
    private let clipboard: ClipboardService
    private let events: BridgeEventSink

    public init(storage: KeyValueStore, tabs: TabsService, indicator: IndicatorService, core: AgentCoreService,
                popup: PopupService, clipboard: ClipboardService, events: BridgeEventSink) {
        self.storage = storage
        self.tabs = tabs
        self.indicator = indicator
        self.core = core
        self.popup = popup
        self.clipboard = clipboard
        self.events = events
    }

    /// Decodes and executes a raw `{ method, params }` message.
    public func handle(message: JSONValue, from client: BridgeClient) async throws -> JSONValue {
        try await handle(try BridgeRequest(message: message), from: client)
    }

    public func handle(_ request: BridgeRequest, from client: BridgeClient) async throws -> JSONValue {
        switch request {
        case .storageGet(let keys):
            return .object(try await storage.get(keys))
        case .storageSet(let items):
            emitStorageChange(try await storage.set(items))
            return .null
        case .storageRemove(let keys):
            emitStorageChange(try await storage.remove(keys))
            return .null

        case .tabsSessionId:
            return .string(tabs.sessionId)
        case .tabsList:
            return .array(tabs.list().map(\.json))
        case .tabsGet(let tabId):
            return try tabs.info(tabId).json
        case .tabsActive:
            return tabs.active()?.json ?? .null
        case .tabsCreate(let url, let active):
            return tabs.create(url: try NavigationTarget.validate(url), active: active).json
        case .tabsNavigate(let tabId, let url):
            try tabs.navigate(tabId, to: try NavigationTarget.validate(url))
            return .null
        case .tabsActivate(let tabId):
            try tabs.activate(tabId)
            return .null
        case .tabsFrames(let tabId):
            return .array(try tabs.frames(tabId).map { .number(Double($0)) })
        case .tabsEvaluate(let tabId, let body, let args, let frameId):
            return try await tabs.evaluate(tabId, body: body, args: args, frameId: frameId)
        case .tabsScreenshot(let tabId, let format, let quality):
            if let quality, !(0...100).contains(quality) {
                throw BridgeError("tabs.screenshot: quality must be between 0 and 100")
            }
            return ["base64": .string(try await tabs.screenshot(tabId, format: format, quality: quality))]

        case .indicatorSet(let tabId, let state):
            try indicator.setIndicator(state, for: tabId)
            return .null

        case .coreRequest(let coreRequest):
            try requirePopup(request, client)
            return try await core.handleRequest(coreRequest)
        case .clipboardWriteText(let text):
            try requirePopup(request, client)
            clipboard.writeText(text)
            return .null
        case .popupClose:
            popup.closePopup()
            return .null
        }
    }

    private func requirePopup(_ request: BridgeRequest, _ client: BridgeClient) throws {
        guard client == .popup else {
            throw BridgeError("\(request.method) is only available to the popup")
        }
    }

    private func emitStorageChange(_ keys: [String]) {
        guard !keys.isEmpty else { return }
        events.emit(.storageChanged(keys: keys))
    }
}
