import AppKit
import OSLog

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private static let log = Logger(subsystem: AppEnvironment.bundleIdentifier, category: "app")

    private var environment: AppEnvironment?
    private var selfCheck: SelfCheckRunner?
    private let agentTools = AgentToolsInstaller()
    /// URLs macOS asked us to open before the browser existed: a launch to open them.
    private var urlsToOpenAtLaunch: [URL] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = MainMenu.build()
        guard let webRoot = Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true),
              FileManager.default.fileExists(atPath: webRoot.appendingPathComponent("agent.html").path)
        else {
            Self.log.fault("web/agent.html is missing from the app bundle; run scripts/bundle.sh")
            let alert = NSAlert()
            alert.messageText = "Loopin is incomplete"
            alert.informativeText = "The bundled web assets (web/agent.html) are missing. Rebuild with scripts/bundle.sh."
            alert.runModal()
            NSApp.terminate(nil)
            return
        }
        let arguments = ProcessInfo.processInfo.arguments
        let reportPath = SelfCheckRunner.reportPath(from: arguments)
        // A self-check signs in with a stand-in session and shares tabs: never in the user's storage.
        let storageURL = reportPath == nil
            ? AppEnvironment.defaultStorageURL()
            : FileManager.default.temporaryDirectory.appendingPathComponent("loopin-self-check-\(UUID().uuidString).json")
        let environment = AppEnvironment(webRoot: webRoot, storageURL: storageURL, background: reportPath != nil)
        self.environment = environment
        environment.start(opening: urlsToOpenAtLaunch)
        urlsToOpenAtLaunch = []

        if let reportPath {
            let runner = SelfCheckRunner(environment: environment, reportURL: URL(fileURLWithPath: reportPath),
                                         arguments: arguments)
            selfCheck = runner
            runner.start()
        } else {
            // Once the first window is on screen, as a sheet on it.
            DispatchQueue.main.async { [weak self] in
                self?.agentTools.suggestIfNeeded(on: environment.frontWindow)
            }
        }
    }

    /// URLs from other apps (`open`, links while Loopin is the default browser). Only web pages:
    /// the URL types in Info.plist are http and https.
    func application(_ application: NSApplication, open urls: [URL]) {
        let pages = urls.filter { url in
            let isWebPage = ["http", "https"].contains(url.scheme?.lowercased()) && url.host?.isEmpty == false
            if !isWebPage { Self.log.error("Not opening \(url.absoluteString, privacy: .public): not a web page") }
            return isWebPage
        }
        if let environment {
            environment.open(pages)
        } else {
            urlsToOpenAtLaunch += pages
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        // The agent keeps running without windows, like any Mac browser.
        false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag, environment?.browser.allWindows.isEmpty ?? false {
            environment?.browser.openWindow()
        }
        return true
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    // MARK: - Actions that reach the delegate when no browser window is key

    @objc func installAgentTools(_ sender: Any?) {
        agentTools.installFromMenu()
    }

    @objc func newWindow(_ sender: Any?) {
        environment?.browser.openWindow()
    }

    @objc func newTab(_ sender: Any?) {
        environment?.browser.openWindow()
    }
}
