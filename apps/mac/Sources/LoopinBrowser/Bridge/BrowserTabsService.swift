import AppKit
import LoopinBrowserCore
import WebKit

/// The bridge's `tabs.*` methods over the browser model.
@MainActor
final class BrowserTabsService: TabsService {
    private let browser: Browser

    init(browser: Browser) {
        self.browser = browser
    }

    var sessionId: String { browser.sessionID }

    func list() -> [TabInfo] {
        browser.allWindows.flatMap { window in
            window.orderedTabs.map { browser.info($0, in: window) }
        }
    }

    func info(_ tabId: TabID) throws -> TabInfo {
        let (tab, window) = try lookup(tabId)
        return browser.info(tab, in: window)
    }

    func active() -> TabInfo? {
        guard let window = browser.focusedWindow, let tab = window.selectedTab else { return nil }
        return browser.info(tab, in: window)
    }

    func create(url: URL, active: Bool) -> TabInfo {
        let (window, tab) = browser.openTabInFocusedWindow(url, select: active)
        return browser.info(tab, in: window)
    }

    func navigate(_ tabId: TabID, to url: URL) throws {
        try lookup(tabId).tab.load(url)
    }

    func activate(_ tabId: TabID) throws {
        let (_, window) = try lookup(tabId)
        browser.selectTab(tabId)
        browser.presenter?.bringToFront(window.id)
    }

    func frames(_ tabId: TabID) throws -> [Int] {
        try lookup(tabId).tab.frameIDs
    }

    func evaluate(_ tabId: TabID, body: String, args: [String: JSONValue], frameId: Int?) async throws -> JSONValue {
        try await lookup(tabId).tab.evaluate(body: body, arguments: args, world: .page, frameId: frameId)
    }

    func screenshot(_ tabId: TabID, format: ScreenshotFormat, quality: Double?) async throws -> String {
        let image = try await lookup(tabId).tab.snapshot()
        return try ImageEncoding.base64(image, format: format, quality: quality)
    }

    private func lookup(_ tabId: TabID) throws -> (tab: BrowserTab, window: BrowserWindowModel) {
        guard let found = browser.tab(tabId) else { throw BridgeError.noTab(tabId) }
        return found
    }
}

enum ImageEncoding {
    /// Chrome's `captureVisibleTab` default JPEG quality.
    static let defaultJPEGQuality = 92.0

    static func base64(_ image: NSImage, format: ScreenshotFormat, quality: Double?) throws -> String {
        guard let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            throw BridgeError("Screenshot produced no image data")
        }
        let bitmap = NSBitmapImageRep(cgImage: cgImage)
        let data: Data? = switch format {
        case .png:
            bitmap.representation(using: .png, properties: [:])
        case .jpeg:
            bitmap.representation(using: .jpeg,
                                  properties: [.compressionFactor: (quality ?? defaultJPEGQuality) / 100])
        }
        guard let data else { throw BridgeError("Could not encode the screenshot as \(format.rawValue)") }
        return data.base64EncodedString()
    }
}
