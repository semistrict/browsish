/// A sidebar workspace is a view of this window's tabs. It never changes tab order or sharing.
public struct Workspaces {
    public private(set) var active: String?
    public private(set) var names: [String] = []
    private var agents: [TabID: String] = [:]
    private var lastSelection: [String: TabID] = [:]

    public init() {}

    public mutating func update(agents: [TabID: String], selected: TabID?) {
        self.agents = agents
        names = Set(agents.values).sorted()
        lastSelection = lastSelection.filter { agents[$0.value] == $0.key }
        // A keyboard shortcut, new tab or external link may take us outside the filter.
        if let selected, let name = agents[selected] {
            lastSelection[name] = selected
            if active != nil { active = name }
        } else {
            active = nil
        }
    }

    public func includes(_ id: TabID) -> Bool {
        active == nil || agents[id] == active
    }

    /// Return the tab to focus when entering a workspace, preserving the user's last choice.
    public mutating func choose(_ name: String?, order: [TabID]) -> TabID? {
        active = name
        guard let name else { return nil }
        return lastSelection[name] ?? order.first { agents[$0] == name }
    }
}
