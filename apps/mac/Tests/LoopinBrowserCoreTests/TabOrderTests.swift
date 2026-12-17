import Testing
@testable import LoopinBrowserCore

@Suite struct TabOrderTests {
    @Test func idsAreMonotonicAndNeverReused() {
        var ids = IDAllocator()
        #expect([ids.allocate(), ids.allocate(), ids.allocate()] == [1, 2, 3])
    }

    @Test func firstTabIsSelectedEvenInBackground() {
        var order = TabOrder()
        order.insert(1, select: false)
        #expect(order.selected == 1)
        order.insert(2, select: false)
        #expect(order.ids == [1, 2] && order.selected == 1)
    }

    @Test func childrenOpenAfterOpenerInOrder() {
        var order = TabOrder()
        order.insert(1, select: true)
        order.insert(2, select: true)
        order.select(1)
        order.insert(3, openedBy: 1, select: false)
        order.insert(4, openedBy: 1, select: false)
        #expect(order.ids == [1, 3, 4, 2])
    }

    @Test func selectingElsewhereResetsChildGrouping() {
        var order = TabOrder()
        order.insert(1, select: true)
        order.insert(2, select: true)
        order.select(1)
        order.insert(3, openedBy: 1, select: false)
        order.select(2)
        order.select(1)
        order.insert(4, openedBy: 1, select: false)
        #expect(order.ids == [1, 4, 3, 2])
    }

    @Test func closingSelectedPicksRightThenLeft() {
        var order = TabOrder()
        for id in 1...3 { order.insert(id, select: true) }
        order.select(2)
        var changed = order.remove(2)
        #expect(changed && order.selected == 3)
        changed = order.remove(3)
        #expect(changed && order.selected == 1)
        changed = order.remove(1)
        #expect(changed && order.selected == nil && order.isEmpty)
    }

    @Test func closingUnselectedKeepsSelection() {
        var order = TabOrder()
        for id in 1...3 { order.insert(id, select: true) }
        let closedOther = order.remove(1)
        #expect(!closedOther && order.selected == 3)
        let closedUnknown = order.remove(42)
        #expect(!closedUnknown)
    }

    @Test func shortcutNumbers() {
        var order = TabOrder()
        for id in 10...12 { order.insert(id, select: true) }
        #expect(order.tab(forShortcutNumber: 1) == 10)
        #expect(order.tab(forShortcutNumber: 3) == 12)
        #expect(order.tab(forShortcutNumber: 4) == nil)
        #expect(order.tab(forShortcutNumber: 9) == 12)
        #expect(order.tab(forShortcutNumber: 0) == nil)
    }

    @Test func offsetsWrap() {
        var order = TabOrder()
        for id in 1...3 { order.insert(id, select: true) }
        #expect(order.tab(offsetFromSelected: 1) == 1)
        #expect(order.tab(offsetFromSelected: -1) == 2)
        order.select(1)
        #expect(order.tab(offsetFromSelected: -1) == 3)
    }

    @Test func indicatorBoardPrefersTabState() {
        let global = IndicatorState(dot: nil, badgeText: "ON", badgeColor: "#16a34a", title: "g", pulsePhase: 0)
        let tab = IndicatorState(dot: "#a855f7", badgeText: "ACT", badgeColor: "#7c3aed", title: "t", pulsePhase: 1)
        var board = IndicatorBoard()
        board.set(global, for: nil)
        board.set(tab, for: 5)
        #expect(board.effective(for: 5) == tab)
        #expect(board.effective(for: 6) == global)
        #expect(board.effective(for: nil) == global)
        #expect(board.isShared(5) && !board.isShared(6))
        board.removeTab(5)
        #expect(board.effective(for: 5) == global)
        board.set(nil, for: nil)
        #expect(board.effective(for: 5) == nil)
    }

    @Test func parsesCSSHexColors() throws {
        let color = try #require(RGBAColor(hex: "#7c3aed"))
        #expect(abs(color.red - 0x7c / 255.0) < 1e-9 && color.alpha == 1)
        #expect(RGBAColor(hex: "#fff") == RGBAColor(red: 1, green: 1, blue: 1))
        #expect(RGBAColor(hex: "#00000080")?.alpha == 128.0 / 255.0)
        #expect(RGBAColor(hex: "red") == nil)
        #expect(RGBAColor(hex: "#12345") == nil)
        #expect(RGBAColor(hex: "#gggggg") == nil)
    }
}
