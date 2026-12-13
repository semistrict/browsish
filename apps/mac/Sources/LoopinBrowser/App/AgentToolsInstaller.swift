import AppKit
import LoopinBrowserCore
import OSLog

/// Offers coding agents the `loopin` command and skills this app ships (`AgentTools`): suggested
/// at startup while they are not installed for this copy of the app, and from the Loopin menu.
@MainActor
final class AgentToolsInstaller {
    private static let log = Logger(subsystem: AppEnvironment.bundleIdentifier, category: "agent-tools")
    /// Set when the user ticks "Don't ask again" in the startup suggestion.
    private static let dontSuggestKey = "AgentToolsDontSuggest"

    private let bundle: Bundle
    private let defaults: UserDefaults

    init(bundle: Bundle = .main, defaults: UserDefaults = .standard) {
        self.bundle = bundle
        self.defaults = defaults
    }

    private var helperExecutable: URL { bundle.bundleURL.appendingPathComponent("Contents/Helpers/loopin") }

    private var tools: AgentTools {
        AgentTools(helperExecutable: helperExecutable,
                   skillsDirectory: bundle.bundleURL.appendingPathComponent("Contents/Resources/skills"),
                   home: FileManager.default.homeDirectoryForCurrentUser)
    }

    /// Whether this build ships the tools (`scripts/bundle.sh` adds them).
    private var shipsTools: Bool { FileManager.default.isExecutableFile(atPath: helperExecutable.path) }

    /// A copy macOS runs from a temporary, randomized location (App Translocation: opened straight
    /// from a download): links into it would break as soon as it quits.
    private var isTranslocated: Bool { bundle.bundlePath.contains("/AppTranslocation/") }

    // MARK: - Startup

    /// Asks whether to install, on `window`, if something is missing or points at another copy of
    /// the app, unless the user said not to ask again.
    func suggestIfNeeded(on window: NSWindow?) {
        guard shipsTools, !isTranslocated, !defaults.bool(forKey: Self.dontSuggestKey) else { return }
        let tools = tools
        guard tools.needsInstall() else { return }

        let alert = NSAlert()
        alert.messageText = "Use Loopin from your coding agents?"
        alert.informativeText = """
            Loopin can install the loopin command (in ~/.local/bin) and the loopin-browser skill \
            for Claude Code and other agents, so you can ask them to “open example.com in Loopin”.

            Sign in to Loopin and run “loopin login” for end-to-end encrypted access to every Loopin tab. \
            You can install the tools later from the Loopin menu.
            """
        alert.addButton(withTitle: "Install")
        alert.addButton(withTitle: "Not Now")
        alert.showsSuppressionButton = true
        alert.suppressionButton?.title = "Don’t ask again"

        let respond = { [weak self] (response: NSApplication.ModalResponse) in
            guard let self else { return }
            if alert.suppressionButton?.state == .on { defaults.set(true, forKey: Self.dontSuggestKey) }
            if response == .alertFirstButtonReturn { install(tools, alwaysReport: false) }
        }
        if let window {
            alert.beginSheetModal(for: window, completionHandler: respond)
        } else {
            respond(alert.runModal())
        }
    }

    // MARK: - Menu

    /// Loopin → Install Command-Line Tool & Agent Skills…
    func installFromMenu() {
        guard shipsTools else {
            let alert = NSAlert()
            alert.messageText = "This build of Loopin has no command-line tool"
            alert.informativeText = "Build the app with scripts/bundle.sh to include the loopin command and agent skills."
            alert.runModal()
            return
        }
        install(tools, alwaysReport: true)
    }

    // MARK: - Installing

    private func install(_ tools: AgentTools, alwaysReport: Bool) {
        let report = tools.install()
        for failure in report.failures {
            Self.log.error("Could not link \(failure.path.path, privacy: .public): \(failure.error, privacy: .public)")
        }
        // A clean install from the startup suggestion needs no second dialog.
        guard alwaysReport || !report.conflicts.isEmpty || !report.failures.isEmpty else { return }
        let alert = NSAlert()
        alert.messageText = report.failures.isEmpty && report.conflicts.isEmpty
            ? "Your agents can use Loopin"
            : "Some of Loopin’s agent tools were not installed"
        alert.informativeText = Self.describe(report)
        alert.runModal()
    }

    private static func describe(_ report: AgentTools.Report) -> String {
        var lines: [String] = []
        let linked = report.installed + report.unchanged
        if !linked.isEmpty {
            lines.append("Installed:")
            lines += linked.map { "  \(tilde($0))" }
        }
        if !report.conflicts.isEmpty {
            lines.append("Left alone (already there, not Loopin’s):")
            lines += report.conflicts.map { "  \(tilde($0.path)): \($0.description)" }
        }
        if !report.failures.isEmpty {
            lines.append("Could not write:")
            lines += report.failures.map { "  \(tilde($0.path)): \($0.error)" }
        }
        lines.append("")
        lines.append("Run “loopin login” with the same account you use in Loopin. Agents start with “loopin skill”. If your shell can’t find loopin, add ~/.local/bin to your PATH.")
        return lines.joined(separator: "\n")
    }

    private static func tilde(_ url: URL) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return url.path.hasPrefix(home + "/") ? "~" + url.path.dropFirst(home.count) : url.path
    }
}
