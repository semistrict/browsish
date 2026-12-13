import AppKit
import LoopinBrowserCore
import WebKit

/// Drives a live end-to-end check of loopin in the app and writes a JSON report.
///
/// Launch with `--self-check <report.json> [--self-check-fixture <url>]`; the app then runs with
/// throwaway storage (see `AppDelegate`). The internal pages' `window.__loopinSelfCheck(options)`
/// (apps/mac/web/src/self-check/) do most of the work; this runner sequences them and adds what
/// only Swift can do or observe:
///
/// 1. the popover, signed out: its check, and a snapshot image of it;
/// 2. the agent page's check: boot, device login, then every agent command on real tabs;
/// 3. the indicator board (what the toolbar and the sidebar's shared marks show);
/// 4. the popover, signed in: its check, a snapshot image, a real click on a `target="_blank"`
///    link (a tab must open and the popover close), then in a reopened popover a real click on
///    its Copy button (the pasteboard must receive the share link and the popover close);
/// 5. a URL handed over the way `open` does (a GetURL Apple event): it must open in a selected tab
///    that the agent shares without anyone switching it on;
/// 6. window images, then the sidebar and tab shortcuts through the real menu key equivalents.
///
/// A page result's `artifacts` ({name: base64}) are written next to the report as files and
/// replaced by their paths. Waits on what the app observes have deadlines only so that a broken
/// path fails its check instead of hanging the run.
@MainActor
final class SelfCheckRunner {
    static let argument = "--self-check"
    static let fixtureArgument = "--self-check-fixture"
    private static let deadline = 30.0

    static func reportPath(from arguments: [String]) -> String? {
        value(after: argument, in: arguments)
    }

    private static func value(after flag: String, in arguments: [String]) -> String? {
        guard let index = arguments.firstIndex(of: flag), arguments.indices.contains(index + 1) else { return nil }
        return arguments[index + 1]
    }

    private let environment: AppEnvironment
    private let reportURL: URL
    private let fixtureURL: String?

    init(environment: AppEnvironment, reportURL: URL, arguments: [String]) {
        self.environment = environment
        self.reportURL = reportURL
        fixtureURL = Self.value(after: Self.fixtureArgument, in: arguments)
    }

    func start() {
        Task { await run() }
    }

    private func run() async {
        var report: [String: JSONValue] = ["startedAt": .string(ISO8601DateFormatter().string(from: Date()))]
        guard let agentView = environment.agent.webView else {
            finish(["error": "agent web view missing"])
            return
        }
        await waitForLoad(of: agentView)

        report["popupSignedOut"] = await popupPhase("signedOut")

        var agentOptions: [String: JSONValue] = [:]
        if let fixtureURL { agentOptions["fixtureUrl"] = .string(fixtureURL) }
        let agentReport = await runPageCheck(in: agentView, name: "agent", options: agentOptions)
        report["agent"] = agentReport
        report["indicatorAfterCommands"] = indicatorReport(name: "toolbar-after-commands")

        report["popupSignedIn"] = await popupPhase("signedIn")

        if let fixtureURL, let page = URL(string: "second.html?opened-by=open", relativeTo: URL(string: fixtureURL)) {
            report["openURL"] = await openFromAnotherApp(page.absoluteURL)
        } else {
            report["openURL"] = ["ok": false, "error": "no fixture URL to open"]
        }
        report["indicatorAtEnd"] = indicatorReport(name: "toolbar-at-end")
        report["windowImages"] = await windowImages()
        report["sidebarAndShortcuts"] = await sidebarAndShortcutsReport()
        report["finishedAt"] = .string(ISO8601DateFormatter().string(from: Date()))
        finish(report)
    }

    // MARK: - Popover

    private func popupPhase(_ phase: String) async -> JSONValue {
        guard let anchor = focusedController?.loopinItem else { return ["error": "no browser window to anchor the popover"] }
        environment.popup.show(relativeTo: anchor)
        guard let popupView = environment.popup.webView else { return ["error": "the popover has no web view"] }
        await waitForLoad(of: popupView)
        var result = await runPageCheck(in: popupView, name: "popup-\(phase)", options: ["phase": .string(phase)])
        guard case .object(var object) = result else { return result }
        object["fitsContent"] = await popoverFit(popupView, check: result)
        object["image"] = .string(await snapshotPNG(of: popupView, name: "popup-\(phase).png"))
        if phase == "signedIn" {
            let sharedTab = environment.browser.focusedWindow?.selectedTab?.id
            object["blankLinkClick"] = await clickBlankLink(in: popupView, check: result)
            // Following the link opened it in a new tab and closed the popover. Back on the shared
            // tab, Copy is clicked in a freshly opened popover.
            if let sharedTab { environment.browser.selectTab(sharedTab) }
            object["copyClick"] = await copyPhase(anchor: anchor)
        } else {
            object["closeViaBridge"] = await closePopupViaBridge(popupView)
        }
        result = .object(object)
        return result
    }

    /// Whether the popover shows the page's whole content (up to its maximum height), as Chrome
    /// sizes extension popups.
    private func popoverFit(_ popupView: WKWebView, check: JSONValue) async -> JSONValue {
        guard let content = check["contentHeight"]?.numberValue else {
            return ["ok": false, "error": "the popup check reported no content height"]
        }
        let expected = min(content, Double(PopupController.maxHeight))
        // The page can report its expanded content before AppKit applies the resize.
        let deadline = ContinuousClock.now + .seconds(2)
        while abs(Double(popupView.bounds.height) - expected) > 1 && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(16))
        }
        let shown = Double(popupView.bounds.height)
        return ["ok": .bool(abs(shown - expected) <= 1), "contentHeight": .number(content), "shownHeight": .number(shown),
                "shownWidth": .number(Double(popupView.bounds.width))]
    }

    /// Calls `popup.close` from the popup page and waits for the popover to close.
    private func closePopupViaBridge(_ popupView: WKWebView) async -> JSONValue {
        let closed = NextEvent(on: environment.popup.closes)
        do {
            _ = try await JavaScriptEvaluation.callAsync(
                in: popupView,
                // Posted after this call returns, so its result is delivered before the page goes away.
                body: """
                    setTimeout(() => window.webkit.messageHandlers.loopinHost.postMessage(
                      { method: "popup.close", params: {} }), 0);
                    return true;
                    """,
                arguments: [:], world: .page, context: "the popup")
        } catch {
            closed.cancel()
            return ["ok": false, "error": .string(String(describing: error))]
        }
        let didClose = await closed.value(within: Self.deadline) != nil
        return ["ok": .bool(didClose && !environment.popup.isShown)]
    }

    /// Opens the popover and clicks its Copy button like a user: the share link must land on the
    /// pasteboard and the popover must close, as an extension popup closes on copy.
    private func copyPhase(anchor: NSToolbarItem) async -> JSONValue {
        environment.popup.show(relativeTo: anchor)
        guard let popupView = environment.popup.webView else { return ["ok": false, "error": "the popover has no web view"] }
        await waitForLoad(of: popupView)
        let check = await runPageCheck(in: popupView, name: "popup-copy", options: ["phase": "copy"])
        guard let point = cssPoint(check["copyButton"]), let expected = check["expectedCopy"]?.stringValue else {
            return ["ok": false, "error": "the popup check reported no Copy button", "check": check]
        }
        let saved = PasteboardSnapshot(NSPasteboard.general)
        defer { saved.restore(to: NSPasteboard.general) }
        let written = NextEvent(on: environment.clipboard.writes)
        let closed = NextEvent(on: environment.popup.closes)
        click(popupView, at: point)
        guard let text = await written.value(within: Self.deadline) else {
            closed.cancel()
            return ["ok": false, "error": "no clipboard.writeText after clicking Copy"]
        }
        let didClose = await closed.value(within: Self.deadline) != nil
        let pasteboard = NSPasteboard.general.string(forType: .string) ?? ""
        return ["ok": .bool(pasteboard == text && text.contains(expected) && didClose && !environment.popup.isShown),
                "pasteboard": .string(pasteboard), "expectedToContain": .string(expected),
                "popoverClosed": .bool(didClose)]
    }

    /// Clicks a `target="_blank"` popup link like a user: it must open in a new tab and close the popover.
    private func clickBlankLink(in popupView: WKWebView, check: JSONValue) async -> JSONValue {
        guard let point = cssPoint(check["blankLink"]), let href = check["blankLink"]?["href"]?.stringValue else {
            return ["ok": false, "error": "the popup check reported no link"]
        }
        let closed = NextEvent(on: environment.popup.closes)
        let opened = NextEvent(on: environment.browser.changes) { change in
            if case .tabUpdated(_, let tabChange) = change { return tabChange.url?.hasPrefix(href) ?? false }
            return false
        }
        click(popupView, at: point)
        let tabChange = await opened.value(within: Self.deadline)
        let didClose = await closed.value(within: Self.deadline) != nil
        guard case .tabUpdated(let tabId, let change) = tabChange else {
            return ["ok": false, "error": .string("no tab opened \(href)"), "popoverClosed": .bool(didClose)]
        }
        return ["ok": .bool(didClose), "href": .string(href), "openedTab": .number(Double(tabId)),
                "openedURL": .string(change.url ?? ""), "popoverClosed": .bool(didClose)]
    }

    // MARK: - Opening URLs from other apps

    /// Sends this process the GetURL Apple event that `open -b com.semistrict.loopin.browser <url>`
    /// (or a link clicked in another app) delivers, then waits for the page: it must open in a new
    /// selected tab of the front window, and the agent must share it (the sidebar marks it).
    private func openFromAnotherApp(_ url: URL) async -> JSONValue {
        let browser = environment.browser
        let indicator = environment.indicator
        let opened = NextEvent(on: browser.changes) { change in
            if case .tabOpened = change { true } else { false }
        }
        let event = NSAppleEventDescriptor(
            eventClass: AEEventClass(kInternetEventClass), eventID: AEEventID(kAEGetURL),
            targetDescriptor: NSAppleEventDescriptor(processIdentifier: ProcessInfo.processInfo.processIdentifier),
            returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
        event.setParam(NSAppleEventDescriptor(string: url.absoluteString), forKeyword: keyDirectObject)
        do {
            try event.sendEvent(options: [.noReply], timeout: Self.deadline)
        } catch {
            opened.cancel()
            return ["ok": false, "error": .string("sending the GetURL event: \(error)")]
        }
        guard case .tabOpened(let tabId, window: let windowId)? = await opened.value(within: Self.deadline) else {
            return ["ok": false, "error": "no tab opened"]
        }
        let shared = NextEvent(on: indicator.changes) { changed in changed == tabId && indicator.board.isShared(tabId) }
        var isShared = indicator.board.isShared(tabId)
        if isShared {
            shared.cancel()
        } else {
            isShared = await shared.value(within: Self.deadline) != nil
        }
        guard let (tab, window) = browser.tab(tabId) else { return ["ok": false, "error": "the opened tab closed"] }
        let info = browser.info(tab, in: window)
        let selected = window.id == windowId && info.active && browser.focusedWindow?.id == window.id
        return [
            "ok": .bool(info.url == url.absoluteString && selected && isShared),
            "tabId": .number(Double(tabId)), "url": .string(info.url), "selectedInFrontWindow": .bool(selected),
            "sharedInSidebar": .bool(isShared),
        ]
    }

    // MARK: - Clicks

    /// A real left click at a CSS point of a web view's viewport, delivered to the web view as
    /// AppKit mouse events: the page sees a trusted click (`event.isTrusted`).
    private func click(_ webView: WKWebView, at point: CGPoint) {
        guard let window = webView.window else { return }
        let location = webView.convert(NSPoint(x: point.x, y: webView.isFlipped ? point.y : webView.bounds.height - point.y),
                                       to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            guard let event = NSEvent.mouseEvent(
                with: type, location: location, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1,
                pressure: type == .leftMouseDown ? 1 : 0)
            else { continue }
            if type == .leftMouseDown { webView.mouseDown(with: event) } else { webView.mouseUp(with: event) }
        }
    }

    private func cssPoint(_ value: JSONValue?) -> CGPoint? {
        guard let x = value?["x"]?.numberValue, let y = value?["y"]?.numberValue else { return nil }
        return CGPoint(x: x, y: y)
    }

    // MARK: - Pages

    private var focusedController: BrowserWindowController? {
        environment.browser.focusedWindowID.flatMap(environment.windows.controller(for:))
    }

    private func waitForLoad(of webView: WKWebView) async {
        let loaded = NextEvent(on: environment.pages.pageLoads) { $0 === webView }
        if environment.pages.hasFinishedLoading(webView) {
            loaded.cancel()
            return
        }
        _ = await loaded.value
    }

    private func runPageCheck(in webView: WKWebView, name: String, options: [String: JSONValue]) async -> JSONValue {
        // WebKit can report the navigation finished before deferred module
        // scripts ran, so also wait for the document's own load event.
        let body = """
            if (document.readyState !== "complete") {
              await new Promise((resolve) => addEventListener("load", resolve, { once: true }));
            }
            if (typeof window.__loopinSelfCheck !== "function") {
              return { skipped: "page defines no window.__loopinSelfCheck", href: location.href };
            }
            return await window.__loopinSelfCheck(options);
            """
        do {
            let result = try await JavaScriptEvaluation.callAsync(
                in: webView, body: body, arguments: ["options": .object(options)], world: .page,
                context: "the \(name) self-check")
            return extractArtifacts(result, prefix: name)
        } catch {
            return ["error": .string(String(describing: error))]
        }
    }

    private func extractArtifacts(_ result: JSONValue, prefix: String) -> JSONValue {
        guard var object = result.objectValue, let artifacts = object["artifacts"]?.objectValue else { return result }
        var paths: [String: JSONValue] = [:]
        for (name, value) in artifacts {
            guard let base64 = value.stringValue, let data = Data(base64Encoded: base64) else { continue }
            let file = artifactURL("\(prefix)-\(name)")
            do {
                try data.write(to: file)
                paths[name] = .string(file.path)
            } catch {
                paths[name] = .string("write failed: \(error.localizedDescription)")
            }
        }
        object["artifacts"] = .object(paths)
        return .object(object)
    }

    // MARK: - What Swift observes

    private func indicatorReport(name: String) -> JSONValue {
        let board = environment.indicator.board
        func describe(_ state: IndicatorState?) -> JSONValue {
            guard let state else { return .null }
            return ["dot": state.dot.map(JSONValue.string) ?? .null, "badgeText": .string(state.badgeText),
                    "badgeColor": .string(state.badgeColor), "title": .string(state.title),
                    "pulsePhase": .number(Double(state.pulsePhase))]
        }
        var perTab: [String: JSONValue] = [:]
        for (tabId, state) in board.perTab {
            perTab[String(tabId)] = describe(state)
        }
        let sharedInSidebar = environment.browser.allWindows.flatMap(\.orderedTabs).map(\.id).filter(board.isShared)
        var report: [String: JSONValue] = [
            "global": describe(board.global), "perTab": .object(perTab),
            "sharedInSidebar": .array(sharedInSidebar.map { .number(Double($0)) }),
        ]
        if let controller = focusedController, let image = controller.loopinButton.image {
            report["toolbarTooltip"] = .string(controller.loopinButton.toolTip ?? "")
            report["toolbarImage"] = .string(writePNG(image, name: "\(name).png", scale: 4))
        }
        return .object(report)
    }

    /// The window as AppKit draws it, and the selected tab as WebKit renders it.
    private func windowImages() async -> JSONValue {
        guard let controller = focusedController, let window = controller.window else { return .null }
        var images: [String: JSONValue] = [:]
        if let view = window.contentView?.superview, let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
            view.cacheDisplay(in: view.bounds, to: bitmap)
            let image = NSImage(size: view.bounds.size)
            image.addRepresentation(bitmap)
            images["window"] = .string(writePNG(image, name: "window.png", scale: 1))
        }
        if let tab = controller.model.selectedTab {
            images["selectedTab"] = .string(await snapshotPNG(of: tab.webView, name: "selected-tab.png"))
        }
        return .object(images)
    }

    private func snapshotPNG(of webView: WKWebView, name: String) async -> String {
        do {
            let image = try await webView.takeSnapshot(configuration: nil)
            return writePNG(image, name: name, scale: 2)
        } catch {
            return "snapshot failed: \(error.localizedDescription)"
        }
    }

    /// Drives the sidebar and tab shortcuts through the real menu key equivalents.
    ///
    /// Persistence: an expanded sidebar is resized to `rememberedWidth` and
    /// collapsed; a collapsed one is expanded. Running the self-check twice
    /// therefore shows the state (and width) the previous launch left behind
    /// as this launch's `initial`.
    private func sidebarAndShortcutsReport() async -> JSONValue {
        let rememberedWidth: CGFloat = 250
        guard let controller = focusedController, let window = controller.window,
              let split = controller.splitViewController
        else { return ["error": "no browser window"] }
        // Activation can complete on a later turn of the run loop. Menu shortcuts sent
        // before that point can reach the app delegate instead of the browser window.
        let focus = Observers<Void>()
        let ready = NextEvent(on: focus)
        let center = NotificationCenter.default
        let observers = [NSApplication.didBecomeActiveNotification, NSWindow.didBecomeKeyNotification].map { name in
            center.addObserver(forName: name, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated {
                    if NSApp.isActive && window.isKeyWindow { focus.notify(()) }
                }
            }
        }
        defer { observers.forEach { center.removeObserver($0) } }
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
        if !NSApp.isActive || !window.isKeyWindow {
            _ = await ready.value(within: Self.deadline)
        }
        guard NSApp.isActive && window.isKeyWindow else {
            return ["ok": false, "error": "The self-check browser window could not become key."]
        }

        var report: [String: JSONValue] = [
            "initial": ["collapsed": .bool(split.isSidebarCollapsed), "width": .number(Double(split.sidebarWidth))],
            "appActive": .bool(NSApp.isActive), "windowIsKey": .bool(window.isKeyWindow),
        ]
        if !split.isSidebarCollapsed {
            split.setSidebarWidth(rememberedWidth)
        }
        let toggled = NextEvent(on: split.sidebarCollapseChanges)
        let handled = pressKey("s", modifiers: [.control, .command], in: window)
        let collapsed = await toggled.value(within: Self.deadline)
        report["afterControlCommandS"] = ["handled": .bool(handled), "collapsed": collapsed.map(JSONValue.bool) ?? .null,
                                         "width": .number(Double(split.sidebarWidth))]

        // Tab shortcuts while the sidebar is in whatever state the toggle left it.
        let model = controller.model
        let start = (count: model.order.count, selected: model.order.selected.flatMap(model.order.index(of:)) ?? -1)
        var shortcuts: [String: JSONValue] = [:]
        var expectations: [Bool] = [collapsed != nil]
        /// Presses a shortcut and records the tab count and selected index it leaves.
        func press(_ name: String, _ key: String, _ modifiers: NSEvent.ModifierFlags, expect: (Int, Int) -> Bool) {
            _ = pressKey(key, modifiers: modifiers, in: window)
            let count = model.order.count
            let selected = model.order.selected.flatMap(model.order.index(of:)) ?? -1
            shortcuts[name] = ["count": .number(Double(count)), "selectedIndex": .number(Double(selected))]
            expectations.append(expect(count, selected))
        }
        shortcuts["start"] = ["count": .number(Double(start.count)), "selectedIndex": .number(Double(start.selected))]
        press("cmdT", "t", .command) { count, selected in count == start.count + 1 && selected == start.count }
        press("cmdW", "w", .command) { count, _ in count == start.count }
        press("cmd1", "1", .command) { _, selected in selected == 0 }
        press("cmdShiftCloseBracket", "}", [.command, .shift]) { _, selected in selected == 1 }
        press("cmdShiftOpenBracket", "{", [.command, .shift]) { _, selected in selected == 0 }
        press("cmd9", "9", .command) { count, selected in selected == count - 1 }
        report["shortcuts"] = .object(shortcuts)
        report["sidebarCollapsedDuringShortcuts"] = .bool(split.isSidebarCollapsed)
        report["ok"] = .bool(!expectations.contains(false))
        return .object(report)
    }

    /// Sends a key-down through the main menu, as a real keystroke would reach it.
    private func pressKey(_ characters: String, modifiers: NSEvent.ModifierFlags, in window: NSWindow) -> Bool {
        guard let event = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, characters: characters,
            charactersIgnoringModifiers: characters, isARepeat: false, keyCode: 0)
        else { return false }
        return NSApp.mainMenu?.performKeyEquivalent(with: event) ?? false
    }

    // MARK: - Files

    private func writePNG(_ image: NSImage, name: String, scale: CGFloat) -> String {
        let size = NSSize(width: image.size.width * scale, height: image.size.height * scale)
        guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width),
                                            pixelsHigh: Int(size.height), bitsPerSample: 8, samplesPerPixel: 4,
                                            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                            bytesPerRow: 0, bitsPerPixel: 0),
              let context = NSGraphicsContext(bitmapImageRep: bitmap)
        else { return "render failed" }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        image.draw(in: NSRect(origin: .zero, size: size))
        NSGraphicsContext.restoreGraphicsState()
        let file = artifactURL(name)
        guard let data = bitmap.representation(using: .png, properties: [:]), (try? data.write(to: file)) != nil else {
            return "write failed"
        }
        return file.path
    }

    private func artifactURL(_ name: String) -> URL {
        let base = reportURL.deletingPathExtension().lastPathComponent
        return reportURL.deletingLastPathComponent().appendingPathComponent("\(base).\(name)")
    }

    private func finish(_ report: [String: JSONValue]) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        do {
            try FileManager.default.createDirectory(at: reportURL.deletingLastPathComponent(),
                                                    withIntermediateDirectories: true)
            try encoder.encode(JSONValue.object(report)).write(to: reportURL)
        } catch {
            FileHandle.standardError.write(Data("self-check: cannot write report: \(error)\n".utf8))
        }
        if !ProcessInfo.processInfo.arguments.contains("--self-check-keep-open") {
            NSApp.terminate(nil)
        }
    }
}

/// The general pasteboard's contents, so a self-check's Copy click leaves the user's clipboard as it was.
@MainActor
private struct PasteboardSnapshot {
    private let items: [[NSPasteboard.PasteboardType: Data]]

    init(_ pasteboard: NSPasteboard) {
        items = (pasteboard.pasteboardItems ?? []).map { item in
            Dictionary(uniqueKeysWithValues: item.types.compactMap { type in item.data(forType: type).map { (type, $0) } })
        }
    }

    func restore(to pasteboard: NSPasteboard) {
        pasteboard.clearContents()
        let restored = items.map { contents in
            let item = NSPasteboardItem()
            for (type, data) in contents { item.setData(data, forType: type) }
            return item
        }
        if !restored.isEmpty { pasteboard.writeObjects(restored) }
    }
}
