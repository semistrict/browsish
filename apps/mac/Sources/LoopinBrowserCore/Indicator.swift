/// An sRGB color parsed from the CSS hex notation the agent core uses.
public struct RGBAColor: Sendable, Equatable {
    public var red: Double
    public var green: Double
    public var blue: Double
    public var alpha: Double

    public init(red: Double, green: Double, blue: Double, alpha: Double = 1) {
        self.red = red
        self.green = green
        self.blue = blue
        self.alpha = alpha
    }

    /// Parses `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`.
    public init?(hex: String) {
        guard hex.hasPrefix("#") else { return nil }
        var digits = Array(hex.dropFirst())
        if digits.count == 3 || digits.count == 4 {
            digits = digits.flatMap { [$0, $0] }
        }
        guard digits.count == 6 || digits.count == 8 else { return nil }
        var components: [Double] = []
        for pair in stride(from: 0, to: digits.count, by: 2) {
            guard let byte = UInt8(String(digits[pair...pair + 1]), radix: 16) else { return nil }
            components.append(Double(byte) / 255)
        }
        self.init(red: components[0], green: components[1], blue: components[2],
                  alpha: components.count == 4 ? components[3] : 1)
    }
}

/// What the loopin toolbar button shows: the native rendering of the
/// extension's action icon dot, badge and tooltip (`activity.ts`).
public struct IndicatorState: Sendable, Equatable {
    /// CSS color of the activity dot on the icon, or `nil` for no dot.
    public var dot: String?
    public var agent: String?
    public var badgeText: String
    public var badgeColor: String
    public var title: String
    /// Alternates 0/1 while a dot pulses; odd phases draw the expanded dot.
    public var pulsePhase: Int

    public init(dot: String?, badgeText: String, badgeColor: String, title: String, pulsePhase: Int, agent: String? = nil) {
        self.agent = agent
        self.dot = dot
        self.badgeText = badgeText
        self.badgeColor = badgeColor
        self.title = title
        self.pulsePhase = pulsePhase
    }

    public var isPulseExpanded: Bool { pulsePhase % 2 != 0 }
}

/// Global and per-tab indicator states. A tab's own state wins over the global
/// one, as `chrome.action` per-tab values override its defaults.
public struct IndicatorBoard: Sendable, Equatable {
    public private(set) var global: IndicatorState?
    public private(set) var perTab: [TabID: IndicatorState] = [:]

    public init() {}

    public mutating func set(_ state: IndicatorState?, for tabId: TabID?) {
        if let tabId {
            perTab[tabId] = state
        } else {
            global = state
        }
    }

    public mutating func removeTab(_ tabId: TabID) {
        perTab[tabId] = nil
    }

    /// What the toolbar shows while `tabId` is selected.
    public func effective(for tabId: TabID?) -> IndicatorState? {
        tabId.flatMap { perTab[$0] } ?? global
    }

    /// A tab is shown as shared while the agent core gives it its own state.
    public func isShared(_ tabId: TabID) -> Bool {
        perTab[tabId] != nil
    }
}
