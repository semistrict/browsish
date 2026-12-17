import AppKit

@main
@MainActor
enum LoopinBrowserApp {
    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
        // `run` returns only at exit; keep the delegate alive until then.
        withExtendedLifetime(delegate) {}
    }
}
