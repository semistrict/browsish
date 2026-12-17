import AppKit
import LoopinBrowserCore
import WebKit

/// Finds and fetches page favicons (WebKit has no favicon API on macOS).
@MainActor
final class FaviconLoader {
    private var images: [URL: NSImage] = [:]
    private var inFlight: [URL: Task<NSImage?, Never>] = [:]

    /// The best icon the page declares, else `/favicon.ico` of its origin.
    func discoverIconURL(in webView: WKWebView) async -> URL? {
        let body = """
            const links = [...document.querySelectorAll('link[rel~="icon" i], link[rel="apple-touch-icon" i]')];
            const size = (link) => {
              const sizes = (link.getAttribute("sizes") || "").toLowerCase();
              if (sizes === "any") return 64;
              const n = parseInt(sizes, 10);
              return Number.isFinite(n) ? n : 16;
            };
            const score = (link) => {
              const s = size(link);
              const isTouch = /apple-touch-icon/i.test(link.rel);
              return (isTouch ? 0 : 1000) - Math.abs(s - 32);
            };
            const best = links.filter((l) => l.href).sort((a, b) => score(b) - score(a))[0];
            if (best) return best.href;
            return location.protocol.startsWith("http") ? new URL("/favicon.ico", location.href).href : null;
            """
        let result = try? await JavaScriptEvaluation.callAsync(
            in: webView, body: body, arguments: [:], world: ContentWorlds.browser, context: "favicon discovery")
        return result?.stringValue.flatMap(URL.init(string:))
    }

    func image(for url: URL) async -> NSImage? {
        if let image = images[url] { return image }
        if let task = inFlight[url] { return await task.value }
        let task = Task<NSImage?, Never> {
            guard let (data, response) = try? await URLSession.shared.data(from: url),
                  (response as? HTTPURLResponse)?.statusCode ?? 200 < 400
            else { return nil }
            return NSImage(data: data)
        }
        inFlight[url] = task
        let image = await task.value
        inFlight[url] = nil
        if let image { images[url] = image }
        return image
    }
}
