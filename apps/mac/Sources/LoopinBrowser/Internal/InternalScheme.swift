import Foundation
import UniformTypeIdentifiers
import WebKit

/// The custom scheme the internal pages (agent, popup) are served from.
///
/// WebKit treats pages served by a `WKURLSchemeHandler` as a secure context
/// with the tuple origin `loopin://app`, so `crypto.subtle`, CORS `fetch` and
/// `wss://` work, and relative ES module imports resolve through the handler.
/// (A `file:` URL is also a secure context but WebKit refuses to load external
/// module scripts from it.) Only internal web views register the handler, so
/// browsing tabs cannot load or fetch `loopin:` URLs.
enum InternalScheme {
    static let name = "loopin"
    static let host = "app"

    static func url(_ path: String) -> URL? {
        URL(string: "\(name)://\(host)/\(path)")
    }

    @MainActor
    static func isInternal(_ origin: WKSecurityOrigin) -> Bool {
        origin.protocol == name && origin.host == host
    }
}

/// Serves files from the bundled `web/` directory under `loopin://app/`.
@MainActor
final class InternalSchemeHandler: NSObject, WKURLSchemeHandler {
    private let root: URL

    init(root: URL) {
        self.root = root.standardizedFileURL
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url else {
            task.didFailWithError(URLError(.badURL))
            return
        }
        guard url.host == InternalScheme.host, let file = resolve(url.path),
              let data = try? Data(contentsOf: file)
        else {
            respond(task, url: url, status: 404, mimeType: "text/plain", body: Data("Not found".utf8))
            return
        }
        respond(task, url: url, status: 200, mimeType: Self.mimeType(for: file), body: data)
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        // Responses are delivered synchronously in start; nothing to cancel.
    }

    /// Maps a URL path to a file inside `root`, refusing anything that escapes it.
    private func resolve(_ path: String) -> URL? {
        let relative = path.hasPrefix("/") ? String(path.dropFirst()) : path
        guard !relative.isEmpty else { return nil }
        let candidate = root.appendingPathComponent(relative).standardizedFileURL
        guard candidate.path.hasPrefix(root.path + "/") else { return nil }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDirectory), !isDirectory.boolValue
        else { return nil }
        return candidate
    }

    private func respond(_ task: any WKURLSchemeTask, url: URL, status: Int, mimeType: String, body: Data) {
        let headers = [
            "Content-Type": mimeType,
            "Content-Length": String(body.count),
            "Cache-Control": "no-store",
        ]
        guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                                             headerFields: headers)
        else {
            task.didFailWithError(URLError(.cannotParseResponse))
            return
        }
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }

    static func mimeType(for file: URL) -> String {
        switch file.pathExtension.lowercased() {
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "html": return "text/html; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json", "map": return "application/json; charset=utf-8"
        case "wasm": return "application/wasm"
        case "svg": return "image/svg+xml"
        default:
            return UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        }
    }
}
