/// A stable integer tab identifier: monotonic and never reused within a run.
public typealias TabID = Int

/// Hands out monotonic integer ids (tabs, windows) that are never reused in a run.
public struct IDAllocator: Sendable {
    private var next: Int

    public init(first: Int = 1) {
        next = first
    }

    public mutating func allocate() -> Int {
        defer { next += 1 }
        return next
    }
}

/// The ordered tabs of one window and which one is selected, independent of
/// any UI. Encodes the browser's placement and selection rules.
public struct TabOrder: Sendable, Equatable {
    public private(set) var ids: [TabID] = []
    public private(set) var selected: TabID?
    /// Which tab opened which (for placing links opened from a page).
    private var openers: [TabID: TabID] = [:]

    public init() {}

    public var isEmpty: Bool { ids.isEmpty }
    public var count: Int { ids.count }

    public func contains(_ id: TabID) -> Bool { ids.contains(id) }

    public func index(of id: TabID) -> Int? { ids.firstIndex(of: id) }

    /// Adds `id`. A tab opened by another goes after its opener and the
    /// opener's other children that directly follow it, so links opened in a
    /// row keep their order; otherwise it goes at the end.
    public mutating func insert(_ id: TabID, openedBy opener: TabID? = nil, select: Bool) {
        precondition(!ids.contains(id), "tab \(id) inserted twice")
        var position = ids.endIndex
        if let opener, let openerIndex = ids.firstIndex(of: opener) {
            position = openerIndex + 1
            while position < ids.endIndex, openers[ids[position]] == opener {
                position += 1
            }
            openers[id] = opener
        }
        ids.insert(id, at: position)
        if select || selected == nil {
            selected = id
        }
    }

    /// Removes `id`. If it was selected, selects its right neighbour, else its
    /// left one. Returns whether the selection changed.
    @discardableResult
    public mutating func remove(_ id: TabID) -> Bool {
        guard let index = ids.firstIndex(of: id) else { return false }
        ids.remove(at: index)
        openers[id] = nil
        for (child, opener) in openers where opener == id {
            openers[child] = nil
        }
        guard selected == id else { return false }
        if ids.isEmpty {
            selected = nil
        } else {
            selected = ids[min(index, ids.count - 1)]
        }
        return true
    }

    /// Selects `id`. Returns whether the selection changed.
    @discardableResult
    public mutating func select(_ id: TabID) -> Bool {
        guard ids.contains(id), selected != id else { return false }
        selected = id
        // Once the user moves on, new links no longer group with old ones.
        openers = openers.filter { $0.value == id }
        return true
    }

    /// The tab ⌘1…⌘9 selects: ⌘1–8 pick by position, ⌘9 is always the last tab.
    public func tab(forShortcutNumber number: Int) -> TabID? {
        guard (1...9).contains(number), !ids.isEmpty else { return nil }
        if number == 9 { return ids.last }
        return number <= ids.count ? ids[number - 1] : nil
    }

    /// The tab `offset` positions from the selected one, wrapping around.
    public func tab(offsetFromSelected offset: Int) -> TabID? {
        guard let selected, let index = ids.firstIndex(of: selected) else { return nil }
        let count = ids.count
        return ids[((index + offset) % count + count) % count]
    }
}
