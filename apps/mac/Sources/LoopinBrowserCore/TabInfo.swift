/// One window's identifier on the bridge.
public typealias WindowID = Int

public enum TabStatus: String, Sendable, Equatable {
    case loading
    case complete
}

/// The bridge's view of a browsing tab (`TabInfo` in host-bridge.ts).
public struct TabInfo: Sendable, Equatable {
    public var tabId: TabID
    public var windowId: WindowID
    public var url: String
    public var title: String
    public var favIconUrl: String?
    public var status: TabStatus
    public var active: Bool

    public init(tabId: TabID, windowId: WindowID, url: String, title: String, favIconUrl: String?,
                status: TabStatus, active: Bool) {
        self.tabId = tabId
        self.windowId = windowId
        self.url = url
        self.title = title
        self.favIconUrl = favIconUrl
        self.status = status
        self.active = active
    }

    public var json: JSONValue {
        var object: [String: JSONValue] = [
            "tabId": .number(Double(tabId)),
            "windowId": .number(Double(windowId)),
            "url": .string(url),
            "title": .string(title),
            "status": .string(status.rawValue),
            "active": .bool(active),
        ]
        if let favIconUrl { object["favIconUrl"] = .string(favIconUrl) }
        return .object(object)
    }
}

/// The fields of a `tabs.updated` event's `changeInfo`; only set fields are sent.
public struct TabChange: Sendable, Equatable {
    public var status: TabStatus?
    public var url: String?
    public var title: String?
    public var favIconUrl: String?

    public init(status: TabStatus? = nil, url: String? = nil, title: String? = nil, favIconUrl: String? = nil) {
        self.status = status
        self.url = url
        self.title = title
        self.favIconUrl = favIconUrl
    }

    public var isEmpty: Bool { status == nil && url == nil && title == nil && favIconUrl == nil }

    public var json: JSONValue {
        var object: [String: JSONValue] = [:]
        if let status { object["status"] = .string(status.rawValue) }
        if let url { object["url"] = .string(url) }
        if let title { object["title"] = .string(title) }
        if let favIconUrl { object["favIconUrl"] = .string(favIconUrl) }
        return .object(object)
    }
}
