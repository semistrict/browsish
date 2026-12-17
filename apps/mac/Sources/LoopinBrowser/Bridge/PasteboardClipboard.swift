import AppKit
import LoopinBrowserCore

/// The bridge's `clipboard.writeText`: the popup's Copy buttons write through
/// the native pasteboard, which needs no page permission or user activation.
@MainActor
final class PasteboardClipboard: ClipboardService {
    /// Announces each text written, after it is on the pasteboard.
    let writes = Observers<String>()
    let pasteboard: NSPasteboard

    init(pasteboard: NSPasteboard) {
        self.pasteboard = pasteboard
    }

    func writeText(_ text: String) {
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
        writes.notify(text)
    }
}
