import Testing
@testable import LoopinBrowserCore

@Suite struct WorkspaceTests {
    @Test func switchingRemembersSelectionsAndFollowsExternalNavigation() {
        var spaces = Workspaces()
        let tabs = [1: "research", 2: "frontend", 3: "research"]
        spaces.update(agents: tabs, selected: 3)
        #expect(spaces.names == ["frontend", "research"])
        #expect(spaces.includes(4))
        #expect(spaces.choose("frontend", order: [1, 2, 3, 4]) == 2)
        spaces.update(agents: tabs, selected: 2)
        #expect(!spaces.includes(1) && spaces.includes(2))
        #expect(spaces.choose("research", order: [1, 2, 3, 4]) == 3)
        spaces.update(agents: [1: "research", 2: "frontend"], selected: 2)
        #expect(spaces.active == "frontend")
        #expect(spaces.choose("research", order: [1, 2, 4]) == 1)
        spaces.update(agents: tabs, selected: 4)
        #expect(spaces.active == nil && spaces.includes(1))
    }
}
