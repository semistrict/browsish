import Foundation
import Testing
@testable import LoopinBrowserCore

@Suite struct AgentToolsTests {
    let root: URL
    let home: URL
    let app: URL
    let fm = FileManager.default

    init() throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("loopin-agent-tools-\(UUID().uuidString)", isDirectory: true)
        home = root.appendingPathComponent("home", isDirectory: true)
        app = root.appendingPathComponent("Applications/Loopin.app", isDirectory: true)
        try makeApp(at: app)
        try fm.createDirectory(at: home, withIntermediateDirectories: true)
    }

    private func makeApp(at app: URL) throws {
        let helpers = app.appendingPathComponent("Contents/Helpers")
        try fm.createDirectory(at: helpers, withIntermediateDirectories: true)
        fm.createFile(atPath: helpers.appendingPathComponent("loopin").path, contents: Data())
        try fm.createDirectory(at: app.appendingPathComponent("Contents/Resources/skills/loopin-browser"),
                               withIntermediateDirectories: true)
    }

    private func tools(for app: URL? = nil) -> AgentTools {
        let app = app ?? self.app
        return AgentTools(helperExecutable: app.appendingPathComponent("Contents/Helpers/loopin"),
                          skillsDirectory: app.appendingPathComponent("Contents/Resources/skills"), home: home)
    }

    private func link(_ relative: String) -> String? {
        try? fm.destinationOfSymbolicLink(atPath: home.appendingPathComponent(relative).path)
    }

    @Test func linksTheCommandAndEachSkillIntoTheApp() throws {
        let report = tools().install()

        #expect(report.failures.isEmpty && report.conflicts.isEmpty)
        #expect(link(".local/bin/loopin") == app.appendingPathComponent("Contents/Helpers/loopin").path)
        #expect(link(".agents/skills/loopin-browser")
            == app.appendingPathComponent("Contents/Resources/skills/loopin-browser").path)
        // No ~/.claude: Claude Code is not set up, so nothing goes there.
        #expect(!fm.fileExists(atPath: home.appendingPathComponent(".claude").path))
        #expect(!tools().needsInstall())
    }

    @Test func linksSkillsForClaudeCodeWhenItIsSetUp() throws {
        try fm.createDirectory(at: home.appendingPathComponent(".claude"), withIntermediateDirectories: true)
        tools().install()

        #expect(link(".claude/skills/loopin-browser") == "../../.agents/skills/loopin-browser")
        let resolved = home.appendingPathComponent(".claude/skills/loopin-browser").resolvingSymlinksInPath()
        #expect(resolved.path == app.appendingPathComponent("Contents/Resources/skills/loopin-browser")
            .resolvingSymlinksInPath().path)
    }

    @Test func needsInstallUntilInstalledAndAgainAfterTheAppMoves() throws {
        #expect(tools().needsInstall())
        tools().install()
        #expect(!tools().needsInstall())

        let moved = root.appendingPathComponent("Elsewhere/Loopin.app")
        try makeApp(at: moved)
        #expect(tools(for: moved).needsInstall())
        let report = tools(for: moved).install()
        #expect(report.installed.count == 2)
        #expect(link(".local/bin/loopin") == moved.appendingPathComponent("Contents/Helpers/loopin").path)
    }

    @Test func replacesDanglingLinks() throws {
        let bin = home.appendingPathComponent(".local/bin")
        try fm.createDirectory(at: bin, withIntermediateDirectories: true)
        try fm.createSymbolicLink(atPath: bin.appendingPathComponent("loopin").path,
                                  withDestinationPath: "/nowhere/loopin")

        #expect(tools().install().installed.contains(bin.appendingPathComponent("loopin")))
    }

    @Test func leavesTheUsersFilesAndLinksAlone() throws {
        let bin = home.appendingPathComponent(".local/bin")
        try fm.createDirectory(at: bin, withIntermediateDirectories: true)
        let ownCli = root.appendingPathComponent("src/loopin/apps/cli/dist/cli.js")
        try fm.createDirectory(at: ownCli.deletingLastPathComponent(), withIntermediateDirectories: true)
        fm.createFile(atPath: ownCli.path, contents: Data())
        try fm.createSymbolicLink(atPath: bin.appendingPathComponent("loopin").path, withDestinationPath: ownCli.path)
        let ownSkill = home.appendingPathComponent(".agents/skills/loopin-browser")
        try fm.createDirectory(at: ownSkill, withIntermediateDirectories: true)

        let report = tools().install()

        #expect(report.conflicts.map(\.path.path) == [bin.appendingPathComponent("loopin").path, ownSkill.path])
        #expect(report.conflicts.map(\.description) == ["a link to \(ownCli.path)", "a folder"])
        #expect(link(".local/bin/loopin") == ownCli.path)
        // Conflicts alone are nothing installing could change.
        #expect(!tools().needsInstall())
    }
}
