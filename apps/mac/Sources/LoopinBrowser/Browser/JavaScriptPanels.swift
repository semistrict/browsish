import AppKit
import WebKit

/// Native `alert`/`confirm`/`prompt` panels: sheets on `window` when there is
/// one, app-modal alerts otherwise.
@MainActor
enum JavaScriptPanels {
    static func alert(message: String, frame: WKFrameInfo, window: NSWindow?) async {
        let alert = makeAlert(message: message, frame: frame)
        alert.addButton(withTitle: "OK")
        _ = await present(alert, on: window)
    }

    static func confirm(message: String, frame: WKFrameInfo, window: NSWindow?) async -> Bool {
        let alert = makeAlert(message: message, frame: frame)
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        return await present(alert, on: window) == .alertFirstButtonReturn
    }

    static func prompt(message: String, defaultText: String?, frame: WKFrameInfo, window: NSWindow?) async -> String? {
        let alert = makeAlert(message: message, frame: frame)
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        let field = NSTextField(string: defaultText ?? "")
        field.frame = NSRect(x: 0, y: 0, width: 280, height: 24)
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        guard await present(alert, on: window) == .alertFirstButtonReturn else { return nil }
        return field.stringValue
    }

    private static func makeAlert(message: String, frame: WKFrameInfo) -> NSAlert {
        let alert = NSAlert()
        let origin = frame.securityOrigin
        alert.messageText = origin.host.isEmpty ? "This page says" : "\(origin.host) says"
        alert.informativeText = message
        return alert
    }

    private static func present(_ alert: NSAlert, on window: NSWindow?) async -> NSApplication.ModalResponse {
        guard let window else { return alert.runModal() }
        return await withCheckedContinuation { continuation in
            alert.beginSheetModal(for: window) { response in
                continuation.resume(returning: response)
            }
        }
    }
}
