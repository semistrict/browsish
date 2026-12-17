import AppKit
import Foundation
import Network
import Testing
import WebKit
@testable import LoopinBrowser
@testable import LoopinBrowserCore

/// Tiny local HTTP server on an ephemeral loopback port so each instance gets its own origin.
private final class LocalHTMLServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "loopin.test.http")
    let port: UInt16

    init(routes: [String: String]) async throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener
        let queue = self.queue

        self.port = try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    listener.stateUpdateHandler = nil
                    if let assigned = listener.port?.rawValue {
                        continuation.resume(returning: assigned)
                    } else {
                        continuation.resume(throwing: URLError(.cannotOpenFile))
                    }
                case .failed(let error):
                    listener.stateUpdateHandler = nil
                    continuation.resume(throwing: error)
                default:
                    break
                }
            }
            listener.newConnectionHandler = { connection in
                Self.handle(connection, routes: routes, queue: queue)
            }
            listener.start(queue: queue)
        }
    }

    var origin: String { "http://127.0.0.1:\(port)" }

    func stop() {
        listener.cancel()
    }

    private static func handle(_ connection: NWConnection, routes: [String: String], queue: DispatchQueue) {
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { data, _, _, _ in
            let requestLine = data.flatMap { String(data: $0, encoding: .utf8) }?
                .split(separator: "\r\n", maxSplits: 1).first
                .map(String.init) ?? ""
            let parts = requestLine.split(separator: " ")
            let rawPath = parts.count >= 2 ? String(parts[1]) : "/"
            let path = rawPath.split(separator: "?", maxSplits: 1).first.map(String.init) ?? "/"

            let body = routes[path] ?? "<!doctype html><p>Not found</p>"
            let status = routes[path] != nil ? "200 OK" : "404 Not Found"
            let bodyData = Data(body.utf8)
            let header = "HTTP/1.1 \(status)\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(bodyData.count)\r\nConnection: close\r\n\r\n"
            var response = Data(header.utf8)
            response.append(bodyData)
            connection.send(content: response, completion: .contentProcessed { _ in
                connection.cancel()
            })
        }
    }
}

@MainActor
private func pumpMainRunLoop() {
    CFRunLoopRunInMode(.defaultMode, 0.025, false)
}

/// Polls `condition` on the main actor while pumping the main CFRunLoop so AppKit/WebKit IPC delivers.
@MainActor
private func waitUntil(timeoutSeconds: Double = 10, condition: @MainActor () -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while Date() < deadline {
        if condition() { return true }
        pumpMainRunLoop()
        await Task.yield()
    }
    return condition()
}

@Suite(.serialized)
@MainActor
struct WKWebViewSubframeTests {
    @Test func registersAndEvaluatesSameOriginAndNestedCrossOriginSubframes() async throws {
        // Ensure AppKit is initialized so WKWebView can spawn WebContent processes in `swift test`.
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)

        let innerServer = try await LocalHTMLServer(routes: [
            "/inner": """
            <!doctype html>
            <html><body>
              <input id="cluster" type="text" value="" />
              <button id="submit" type="button">Create Case</button>
              <p id="status">idle</p>
              <script>
                document.getElementById("submit").addEventListener("click", () => {
                  document.getElementById("status").textContent =
                    "submitted:" + document.getElementById("cluster").value;
                });
              </script>
            </body></html>
            """,
        ])
        defer { innerServer.stop() }

        let midServer = try await LocalHTMLServer(routes: [
            "/mid": """
            <!doctype html>
            <html><body>
              <h2>Embedded Portal</h2>
              <iframe id="inner-frame" src="\(innerServer.origin)/inner" width="400" height="200"></iframe>
            </body></html>
            """,
        ])
        defer { midServer.stop() }

        let topServer = try await LocalHTMLServer(routes: [
            "/": """
            <!doctype html>
            <html><head><title>Top Console</title></head><body>
              <h1>Support</h1>
              <iframe id="same-frame" src="/same" width="300" height="100"></iframe>
              <iframe id="cross-frame" src="\(midServer.origin)/mid" width="500" height="300"></iframe>
            </body></html>
            """,
            "/same": """
            <!doctype html>
            <html><body><p id="same-label">Same-origin child</p></body></html>
            """,
            "/plain": """
            <!doctype html>
            <html><head><title>Plain</title></head><body><p>No iframes here</p></body></html>
            """,
        ])
        defer { topServer.stop() }

        let config = BrowsingConfiguration()
        let browser = Browser(configuration: config)
        let tabsService = BrowserTabsService(browser: browser)
        let (_, tab) = browser.openWindow(with: nil)
        defer { browser.closeTab(tab.id) }

        // Attach the WKWebView to an offscreen NSWindow before loading so WebKit lays out and loads nested subframes.
        let window = NSWindow(
            contentRect: NSRect(x: -2000, y: -2000, width: 800, height: 600),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        tab.webView.frame = window.contentView?.bounds ?? NSRect(x: 0, y: 0, width: 800, height: 600)
        window.contentView?.addSubview(tab.webView)
        window.orderBack(nil)
        defer { window.close() }

        tab.load(URL(string: "\(topServer.origin)/")!)

        // Wait for all 3 subframes (same-origin, mid cross-origin, inner nested cross-origin) to register
        // via BrowsingConfiguration's WKUserScript + loopinFrames message handler.
        let registered = await waitUntil(timeoutSeconds: 15) {
            (try? tabsService.frames(tab.id).count) == 4 && tab.status == .complete
        }
        let frameIDs = try tabsService.frames(tab.id)
        #expect(registered, "Expected 4 frames (main + 3 subframes), got \(frameIDs)")
        #expect(frameIDs.first == 0)

        // Evaluate inside every registered frame via BrowserTabsService and inspect origin, path, and world isolation.
        var frameMeta: [Int: (origin: String, path: String, leakedHandler: Bool)] = [:]
        for fid in frameIDs {
            let value = try await tabsService.evaluate(
                tab.id,
                body: """
                return {
                  origin: location.origin,
                  path: location.pathname,
                  leakedHandler: Boolean(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.loopinFrames)
                };
                """,
                args: [:],
                frameId: fid
            )
            let origin = value["origin"]?.stringValue ?? ""
            let path = value["path"]?.stringValue ?? ""
            let leaked = value["leakedHandler"]?.boolValue ?? true
            frameMeta[fid] = (origin, path, leaked)
            // ContentWorlds.browser keeps loopinFrames invisible to page scripts.
            #expect(leaked == false)
        }

        #expect(frameMeta[0]?.origin == topServer.origin)
        #expect(frameMeta[0]?.path == "/")

        let sameFrameID = frameMeta.first { $0.value.origin == topServer.origin && $0.value.path == "/same" }?.key
        let midFrameID = frameMeta.first { $0.value.origin == midServer.origin && $0.value.path == "/mid" }?.key
        let innerFrameID = frameMeta.first { $0.value.origin == innerServer.origin && $0.value.path == "/inner" }?.key
        #expect(sameFrameID != nil)
        #expect(midFrameID != nil)
        #expect(innerFrameID != nil)

        // Drive the form inside the 2-level nested cross-origin WKWebView frame.
        let innerResult = try await tabsService.evaluate(
            tab.id,
            body: """
            const input = document.getElementById("cluster");
            input.value = clusterName;
            document.getElementById("submit").click();
            return document.getElementById("status").textContent;
            """,
            args: ["clusterName": .string("prod-gke-1")],
            frameId: innerFrameID
        )
        #expect(innerResult == .string("submitted:prod-gke-1"))

        // Navigating to a page without iframes clears registered subframes and rejects stale frame IDs.
        try tabsService.navigate(tab.id, to: URL(string: "\(topServer.origin)/plain")!)
        let navigated = await waitUntil(timeoutSeconds: 10) {
            tab.url?.path == "/plain" && tab.title == "Plain" && tab.status == .complete
        }
        #expect(navigated)
        let framesAfterNav = try tabsService.frames(tab.id)
        #expect(framesAfterNav == [0], "framesAfterNav=\(framesAfterNav) url=\(tab.url?.absoluteString ?? "nil")")

        var staleError: BridgeError?
        do {
            _ = try await tabsService.evaluate(tab.id, body: "return 1;", args: [:], frameId: innerFrameID)
        } catch let error as BridgeError {
            staleError = error
        }
        #expect(staleError?.message.contains("no longer exists") == true)
    }

    @Test func unregistersRemovedIframeWithoutDroppingSurvivingCrossOriginFrames() async throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)

        let keepServer = try await LocalHTMLServer(routes: [
            "/keep": "<!doctype html><html><body><p id=\"kept\">alive</p></body></html>",
        ])
        defer { keepServer.stop() }

        let dropServer = try await LocalHTMLServer(routes: [
            "/drop": "<!doctype html><html><body><p>ephemeral</p></body></html>",
        ])
        defer { dropServer.stop() }

        let topServer = try await LocalHTMLServer(routes: [
            "/": """
            <!doctype html>
            <html><head><title>Dynamic Frames</title></head><body>
              <iframe id="keep-frame" src="\(keepServer.origin)/keep" width="200" height="100"></iframe>
              <iframe id="drop-frame" src="\(dropServer.origin)/drop" width="200" height="100"></iframe>
            </body></html>
            """,
        ])
        defer { topServer.stop() }

        let config = BrowsingConfiguration()
        let browser = Browser(configuration: config)
        let tabsService = BrowserTabsService(browser: browser)
        let (_, tab) = browser.openWindow(with: nil)
        defer { browser.closeTab(tab.id) }

        let window = NSWindow(
            contentRect: NSRect(x: -2000, y: -2000, width: 600, height: 400),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        tab.webView.frame = window.contentView?.bounds ?? NSRect(x: 0, y: 0, width: 600, height: 400)
        window.contentView?.addSubview(tab.webView)
        window.orderBack(nil)
        defer { window.close() }

        tab.load(URL(string: "\(topServer.origin)/")!)
        let loaded = await waitUntil(timeoutSeconds: 10) {
            (try? tabsService.frames(tab.id).count) == 3 && tab.title == "Dynamic Frames" && tab.status == .complete
        }
        #expect(loaded)

        // Identify which frame ID corresponds to keepServer.
        var keepID: Int?
        for fid in try tabsService.frames(tab.id) where fid != 0 {
            let origin = try await tabsService.evaluate(tab.id, body: "return location.origin;", args: [:], frameId: fid)
            if origin == .string(keepServer.origin) { keepID = fid }
        }
        #expect(keepID != nil)

        // Remove the second iframe from the DOM; pagehide unregisters it while keepServer stays callable.
        _ = try await tabsService.evaluate(
            tab.id,
            body: "document.getElementById('drop-frame').remove(); return true;",
            args: [:],
            frameId: 0
        )
        let pruned = await waitUntil(timeoutSeconds: 10) {
            (try? tabsService.frames(tab.id).count) == 2
        }
        #expect(pruned)
        #expect(try tabsService.frames(tab.id) == [0, keepID!])

        let keptText = try await tabsService.evaluate(
            tab.id,
            body: "return document.getElementById('kept').textContent;",
            args: [:],
            frameId: keepID
        )
        #expect(keptText == .string("alive"))
    }
}
