import AuthenticationServices
import AVFoundation
import QuartzCore
import UIKit
import UIKit.UIGestureRecognizerSubclass
import WebKit

private let defaultRemoteHost = "https://browsish.semistrict.com"

/// Catches a fast inertial fling on touch-down with 0ms latency (bypassing WKWebView IPC)
/// and suppresses accidental tap activation if the finger lifts without dragging.
private final class FlingCatchGestureRecognizer: UIGestureRecognizer {
    var shouldCatchAt: ((CGPoint) -> Bool)?
    var onCatch: (() -> Void)?
    private var caughtFastFling = false
    private var startPoint: CGPoint = .zero

    override func reset() {
        super.reset()
        caughtFastFling = false
        startPoint = .zero
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        guard touches.count == 1, let touch = touches.first else {
            state = .failed
            return
        }
        let pt = touch.location(in: view)
        if shouldCatchAt?(pt) == true {
            caughtFastFling = true
            startPoint = pt
            onCatch?()
        } else {
            state = .failed
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesMoved(touches, with: event)
        guard caughtFastFling, let touch = touches.first else {
            state = .failed
            return
        }
        let pt = touch.location(in: view)
        if hypot(pt.x - startPoint.x, pt.y - startPoint.y) > 8.0 {
            // User transitioned into a drag: fail so `nativeScrollPan` takes over cleanly.
            state = .failed
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        if caughtFastFling {
            state = .recognized
        } else {
            state = .failed
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        state = .cancelled
    }
}

/// Hosts the native Rust + Skia Metal layer directly behind a transparent `WKWebView`
/// that renders 100% of the shared Browsish web chrome and mobile UI.
final class BrowserViewController: UIViewController {
    private let metalView = MetalHostView()
    private var webView: WKWebView!
    private var host: OpaquePointer?
    private var displayLink: CADisplayLink?
    private var isForeground: Bool = true
    private var rootOrigin: String = defaultRemoteHost
    private var activeDownloads: [ObjectIdentifier: (WKDownload, URL?)] = [:]
    private var authSession: ASWebAuthenticationSession?
    private var pendingWake: Bool = false
    private var keyboardOverlapHeight: CGFloat = 0
    private var highRefreshUntil: CFTimeInterval = 0
    private var isHighRefreshActive: Bool = false
    private var initialTargetUrl: URL?
    private var nativeTouchScrollAllowed: Bool = false
    private var nativeScrollPan: UIPanGestureRecognizer?
    private var flingCatchRecognizer: FlingCatchGestureRecognizer?

    private final class WeakHostBox {
        weak var controller: BrowserViewController?
        init(_ controller: BrowserViewController) {
            self.controller = controller
        }
    }

    private var callbackBox: Unmanaged<WeakHostBox>?

    override var preferredStatusBarStyle: UIStatusBarStyle {
        .lightContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        view.backgroundColor = UIColor(red: 0.027, green: 0.043, blue: 0.078, alpha: 1.0)
        configureAudioSession()

        // 1. Native Metal backing view (behind WKWebView).
        metalView.frame = view.bounds
        metalView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(metalView)

        // 2. Transparent WKWebView rendering 100% of the shared web UI above Metal.
        let config = WKWebViewConfiguration()
        let dataStore = WKWebsiteDataStore.default()
        config.websiteDataStore = dataStore
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.applicationNameForUserAgent = "Version/18.0 Mobile/15E148 Safari/604.1 Browsish/0.2"

        let userContent = WKUserContentController()
        let bridgeScript = WKUserScript(
            source: iosNativeBridgeJS,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        userContent.addUserScript(bridgeScript)
        userContent.add(self, name: "browsish")
        config.userContentController = userContent

        browsish_ios_begin_cookie_mirroring()
        dataStore.httpCookieStore.add(self)
        mirrorCookies(from: dataStore.httpCookieStore)

        let wv = WKWebView(frame: view.bounds, configuration: config)
        wv.isOpaque = false
        wv.backgroundColor = .clear
        wv.scrollView.backgroundColor = .clear
        wv.scrollView.isScrollEnabled = false
        wv.scrollView.bounces = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.scrollView.delegate = self
        wv.allowsBackForwardNavigationGestures = false
        if #available(iOS 16.4, *) {
            wv.isInspectable = true
        }
        wv.navigationDelegate = self
        wv.uiDelegate = self
        webView = wv
        view.addSubview(wv)

        // Native 120Hz UIKit pan & instant fling-catch bypass WKWebView's 60Hz cross-process
        // pointermove IPC during single-finger page scrolling while leaving taps, long-presses,
        // pinch-to-zoom, and all chrome overlays (URL bar, menus, tab sheets) untouched.
        let flingCatch = FlingCatchGestureRecognizer(target: nil, action: nil)
        flingCatch.cancelsTouchesInView = true
        flingCatch.delaysTouchesBegan = false
        flingCatch.delaysTouchesEnded = false
        flingCatch.delegate = self
        flingCatch.shouldCatchAt = { [weak self] ptInWebView in
            guard let self, self.canHandleNativeScroll(atWebViewPoint: ptInWebView),
                  let host = self.host
            else { return false }
            return browsish_ios_is_fast_fling(host)
        }
        flingCatch.onCatch = { [weak self] in
            guard let self, let host = self.host else { return }
            browsish_ios_cancel_fling(host)
            self.boostDisplayLink()
        }
        wv.addGestureRecognizer(flingCatch)
        flingCatchRecognizer = flingCatch

        let pan = UIPanGestureRecognizer(target: self, action: #selector(onNativeScrollPan(_:)))
        pan.minimumNumberOfTouches = 1
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = true
        pan.delaysTouchesBegan = false
        pan.delaysTouchesEnded = false
        pan.delegate = self
        wv.addGestureRecognizer(pan)
        nativeScrollPan = pan

        // 3. Initialize native Rust + Skia Metal host attached to `metalView.metalLayer`.
        let box = Unmanaged.passRetained(WeakHostBox(self))
        callbackBox = box

        let callbacks = BrowsishIosCallbacks(
            user_data: box.toOpaque(),
            eval_js: { userData, ptr, len in
                guard let userData, let ptr, len > 0 else { return }
                let box = Unmanaged<WeakHostBox>.fromOpaque(userData).takeUnretainedValue()
                let data = Data(bytes: ptr, count: len)
                guard let script = String(data: data, encoding: .utf8) else { return }
                if Thread.isMainThread {
                    box.controller?.webView?.evaluateJavaScript(script, completionHandler: nil)
                } else {
                    DispatchQueue.main.async {
                        box.controller?.webView?.evaluateJavaScript(script, completionHandler: nil)
                    }
                }
            },
            set_metal_frame: { userData, x, y, width, height, visible in
                guard let userData else { return }
                let box = Unmanaged<WeakHostBox>.fromOpaque(userData).takeUnretainedValue()
                let apply = {
                    guard let vc = box.controller else { return }
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    if visible && width >= 1.0 && height >= 1.0 {
                        vc.metalView.frame = CGRect(x: x, y: y, width: width, height: height)
                        vc.metalView.isHidden = false
                    } else {
                        vc.metalView.isHidden = true
                    }
                    CATransaction.commit()
                }
                if Thread.isMainThread {
                    apply()
                } else {
                    DispatchQueue.main.async(execute: apply)
                }
            },
            write_clipboard: { _, ptr, len in
                guard let ptr, len > 0 else { return }
                let data = Data(bytes: ptr, count: len)
                guard let text = String(data: data, encoding: .utf8) else { return }
                DispatchQueue.main.async {
                    UIPasteboard.general.string = text
                }
            },
            wake_main: { userData in
                guard let userData else { return }
                let box = Unmanaged<WeakHostBox>.fromOpaque(userData).takeUnretainedValue()
                DispatchQueue.main.async {
                    box.controller?.scheduleWakeTick()
                }
            }
        )

        let layerPtr = Unmanaged.passUnretained(metalView.metalLayer).toOpaque()
        host = browsish_ios_host_create(layerPtr, Double(currentScale()), callbacks)

        // 4. Adaptive ProMotion CADisplayLink (120Hz during flings/interaction, 20Hz idle backstop).
        let link = CADisplayLink(target: self, selector: #selector(onDisplayLink(_:)))
        link.add(to: .main, forMode: .common)
        displayLink = link
        boostDisplayLink()

        // 5. Lifecycle & keyboard observers.
        let nc = NotificationCenter.default
        nc.addObserver(
            self,
            selector: #selector(onDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(onWillEnterForeground),
            name: UIApplication.willEnterForegroundNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(onDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(onKeyboardFrameChanged(_:)),
            name: UIResponder.keyboardWillChangeFrameNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(onKeyboardWillHide(_:)),
            name: UIResponder.keyboardWillHideNotification,
            object: nil
        )

        loadInitialUrl()
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        displayLink?.invalidate()
        displayLink = nil
        if let webView {
            webView.configuration.websiteDataStore.httpCookieStore.remove(self)
            webView.configuration.userContentController.removeScriptMessageHandler(forName: "browsish")
        }
        if let host {
            browsish_ios_host_destroy(host)
            self.host = nil
        }
        callbackBox?.release()
        callbackBox = nil
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        layoutWebView()
        boostDisplayLink()
    }

    private func layoutWebView() {
        guard let webView else { return }
        let b = view.bounds
        let targetH = max(1.0, b.height - keyboardOverlapHeight)
        let targetFrame = CGRect(x: b.origin.x, y: b.origin.y, width: b.width, height: targetH)
        if webView.frame != targetFrame {
            webView.frame = targetFrame
        }
        if webView.scrollView.contentOffset != .zero {
            webView.scrollView.setContentOffset(.zero, animated: false)
        }
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        if let host {
            browsish_ios_did_receive_memory_warning(host)
        }
    }

    func openIncomingURL(_ url: URL) {
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "browsish" {
            // Return from external Bouncer sign-in; dismiss any active auth sheet.
            authSession?.cancel()
            authSession = nil
            return
        }
        if scheme == "http" || scheme == "https" {
            guard let host else { return }
            let raw = url.absoluteString
            raw.withCString { cstr in
                browsish_ios_open_external_url(host, cstr, raw.utf8.count)
            }
        }
    }

    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        try? session.setActive(true)
    }

    private func currentScale() -> CGFloat {
        if let screen = view.window?.windowScene?.screen {
            return max(1.0, screen.scale)
        }
        return max(1.0, traitCollection.displayScale)
    }

    private func loadInitialUrl() {
        let env = ProcessInfo.processInfo.environment
        let raw = env["BROWSISH_REMOTE"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let stored = UserDefaults.standard.string(forKey: "browsish.lastRemoteUrl")
        let targetStr = (raw?.isEmpty == false ? raw! : nil)
            ?? (stored?.isEmpty == false ? stored! : nil)
            ?? defaultRemoteHost

        let normalized: String
        if targetStr.contains("://") {
            normalized = targetStr
        } else if targetStr.hasPrefix("127.0.0.1") || targetStr.hasPrefix("localhost") {
            normalized = "http://\(targetStr)"
        } else {
            normalized = "https://\(targetStr)"
        }

        guard let startUrl = URL(string: normalized) ?? URL(string: defaultRemoteHost) else {
            return
        }
        if let scheme = startUrl.scheme, let hostName = startUrl.host {
            if let port = startUrl.port {
                rootOrigin = "\(scheme)://\(hostName):\(port)"
            } else {
                rootOrigin = "\(scheme)://\(hostName)"
            }
        }

        var comps = URLComponents(url: startUrl, resolvingAgainstBaseURL: false)
        var queryItems = comps?.queryItems ?? []
        if let pageUrl = env["BROWSISH_INITIAL_URL"], !pageUrl.isEmpty {
            queryItems.append(URLQueryItem(name: "url", value: pageUrl))
        }
        if env["BROWSISH_SHOW_HUD"] == "1" {
            queryItems.append(URLQueryItem(name: "hud", value: "1"))
        }
        if !queryItems.isEmpty {
            comps?.queryItems = queryItems
        }
        let finalUrl = comps?.url ?? startUrl
        initialTargetUrl = finalUrl
        webView.load(URLRequest(url: finalUrl))
    }

    private func boostDisplayLink(duration: CFTimeInterval = 0.4) {
        let now = CACurrentMediaTime()
        highRefreshUntil = max(highRefreshUntil, now + duration)
        updateDisplayLinkCadence(now: now)
    }

    private func updateDisplayLinkCadence(now: CFTimeInterval = CACurrentMediaTime()) {
        guard let link = displayLink else { return }
        let animating = host.map { browsish_ios_has_active_animation($0) } ?? false
        let wantHigh = animating || now < highRefreshUntil
        if wantHigh == isHighRefreshActive { return }
        isHighRefreshActive = wantHigh
        if #available(iOS 15.0, *) {
            if wantHigh {
                link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
            } else {
                link.preferredFrameRateRange = CAFrameRateRange(minimum: 15, maximum: 30, preferred: 20)
            }
        }
    }

    private func scheduleWakeTick() {
        if pendingWake { return }
        pendingWake = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.pendingWake = false
            // Never call `nextDrawable()` out-of-band from network wakes; keep all Metal
            // presentation strictly phase-locked to the 120Hz CADisplayLink VSync.
            self.boostDisplayLink()
        }
    }

    private func tickNow() {
        guard let host else { return }
        browsish_ios_tick(host, Double(currentScale()), isForeground)
        updateDisplayLinkCadence()
    }

    @objc private func onDisplayLink(_ link: CADisplayLink) {
        tickNow()
    }

    private func canHandleNativeScroll(atWebViewPoint ptInWebView: CGPoint) -> Bool {
        guard nativeTouchScrollAllowed,
              !metalView.isHidden,
              metalView.bounds.width >= 1.0,
              metalView.bounds.height >= 1.0,
              let host,
              !browsish_ios_is_zoomed(host),
              let webView
        else { return false }
        let ptInMetal = metalView.convert(ptInWebView, from: webView)
        return metalView.bounds.contains(ptInMetal)
    }

    @objc private func onNativeScrollPan(_ pan: UIPanGestureRecognizer) {
        guard let host else { return }
        switch pan.state {
        case .began:
            let loc = pan.location(in: metalView)
            let trans = pan.translation(in: metalView)
            let anchor = CGPoint(x: loc.x - trans.x, y: loc.y - trans.y)
            browsish_ios_touch_scroll_begin(
                host,
                Float(anchor.x),
                Float(anchor.y),
                Float(metalView.bounds.width),
                Float(metalView.bounds.height)
            )
            if abs(trans.x) > 1e-3 || abs(trans.y) > 1e-3 {
                browsish_ios_touch_scroll_move(
                    host,
                    Float(loc.x),
                    Float(loc.y),
                    Float(-trans.x),
                    Float(-trans.y)
                )
            }
            pan.setTranslation(.zero, in: metalView)
            boostDisplayLink()
        case .changed:
            let loc = pan.location(in: metalView)
            let trans = pan.translation(in: metalView)
            pan.setTranslation(.zero, in: metalView)
            if abs(trans.x) > 1e-3 || abs(trans.y) > 1e-3 {
                browsish_ios_touch_scroll_move(
                    host,
                    Float(loc.x),
                    Float(loc.y),
                    Float(-trans.x),
                    Float(-trans.y)
                )
            }
            boostDisplayLink()
        case .ended:
            let vel = pan.velocity(in: metalView)
            browsish_ios_touch_scroll_end(
                host,
                Float(-vel.x / 1000.0),
                Float(-vel.y / 1000.0)
            )
            boostDisplayLink()
        case .cancelled, .failed:
            browsish_ios_cancel_fling(host)
        default:
            break
        }
    }

    @objc private func onDidEnterBackground() {
        isForeground = false
        displayLink?.isPaused = true
        tickNow()
    }

    @objc private func onWillEnterForeground() {
        isForeground = true
        displayLink?.isPaused = false
        boostDisplayLink()
        tickNow()
    }

    @objc private func onDidBecomeActive() {
        isForeground = true
        displayLink?.isPaused = false
        boostDisplayLink()
        tickNow()
    }

    @objc private func onKeyboardFrameChanged(_ notification: Notification) {
        guard let userInfo = notification.userInfo,
              let endFrameScreen = (userInfo[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue
        else { return }
        let endFrameInView = view.convert(endFrameScreen, from: nil)
        // Ignore floating/undocked iPad keyboards that don't dock to the bottom edge.
        let docked = endFrameInView.maxY >= view.bounds.maxY - 1.0
        let overlap = docked ? max(0, view.bounds.maxY - endFrameInView.minY) : 0
        applyKeyboardOverlap(overlap, userInfo: userInfo)
    }

    @objc private func onKeyboardWillHide(_ notification: Notification) {
        applyKeyboardOverlap(0, userInfo: notification.userInfo)
    }

    private func applyKeyboardOverlap(_ overlap: CGFloat, userInfo: [AnyHashable: Any]?) {
        let clamped = max(0, min(overlap, view.bounds.height - 120))
        if abs(clamped - keyboardOverlapHeight) < 0.5 {
            webView?.scrollView.setContentOffset(.zero, animated: false)
            return
        }
        keyboardOverlapHeight = clamped
        boostDisplayLink(duration: 0.6)
        let duration = (userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0.25
        let curveRaw = (userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? NSNumber)?.uintValue ?? 7
        let options = UIView.AnimationOptions(rawValue: (curveRaw << 16) | UIView.AnimationOptions.beginFromCurrentState.rawValue)
        UIView.animate(withDuration: duration, delay: 0, options: options) {
            self.layoutWebView()
        } completion: { _ in
            self.boostDisplayLink()
        }
    }

    private func mirrorCookies(from store: WKHTTPCookieStore) {
        store.getAllCookies { cookies in
            let payload: [[String: Any]] = cookies.map { cookie in
                [
                    "name": cookie.name,
                    "value": cookie.value,
                    "domain": cookie.domain,
                    "path": cookie.path,
                    "secure": cookie.isSecure,
                ]
            }
            guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
                return
            }
            data.withUnsafeBytes { rawBuf in
                if let base = rawBuf.bindMemory(to: CChar.self).baseAddress {
                    browsish_ios_set_cookies_json(base, data.count)
                }
            }
        }
    }

    private func handleNativePaste() {
        guard let text = UIPasteboard.general.string, !text.isEmpty else { return }
        guard let encodedData = try? JSONEncoder().encode(text),
              let encoded = String(data: encodedData, encoding: .utf8)
        else { return }
        let script = "window.__BROWSISH_NATIVE__&&window.__BROWSISH_NATIVE__._handleNativePaste(\(encoded));"
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private func openExternalUrl(_ raw: String) {
        guard let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https"
        else {
            return
        }
        // Prefer ASWebAuthenticationSession so Bouncer sign-in opens in-app with shared Safari
        // cookies/passkeys and returns cleanly via `browsish://` without losing app context.
        authSession?.cancel()
        let session = ASWebAuthenticationSession(
            url: url,
            callbackURLScheme: "browsish"
        ) { [weak self] _, _ in
            self?.authSession = nil
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = false
        authSession = session
        if !session.start() {
            authSession = nil
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
    }

    private func shareDownload(atPath rawPath: String) {
        let fileUrl = URL(fileURLWithPath: rawPath).standardizedFileURL
        let downloadsRoot = downloadsDirectory().standardizedFileURL
        guard fileUrl.path.hasPrefix(downloadsRoot.path),
              FileManager.default.fileExists(atPath: fileUrl.path)
        else { return }

        let sheet = UIActivityViewController(activityItems: [fileUrl], applicationActivities: nil)
        if let pop = sheet.popoverPresentationController {
            pop.sourceView = view
            pop.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 80, width: 1, height: 1)
        }
        present(sheet, animated: true)
    }

    private func downloadsDirectory() -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("BrowsishDownloads", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func uniqueDownloadURL(suggestedFilename: String) -> URL {
        let cleaned = sanitizeDownloadFilename(suggestedFilename)
        let dir = downloadsDirectory()
        let first = dir.appendingPathComponent(cleaned)
        if !FileManager.default.fileExists(atPath: first.path) {
            return first
        }
        let stem = (cleaned as NSString).deletingPathExtension
        let ext = (cleaned as NSString).pathExtension
        for idx in 1...1000 {
            let candidateName = ext.isEmpty ? "\(stem) (\(idx))" : "\(stem) (\(idx)).\(ext)"
            let candidate = dir.appendingPathComponent(candidateName)
            if !FileManager.default.fileExists(atPath: candidate.path) {
                return candidate
            }
        }
        return dir.appendingPathComponent("\(UUID().uuidString)-\(cleaned)")
    }

    private func sanitizeDownloadFilename(_ raw: String) -> String {
        let base = raw
            .components(separatedBy: CharacterSet(charactersIn: "/\\"))
            .last?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .drop(while: { $0 == "." }) ?? ""
        let safe = String(base).map { ch -> Character in
            if ch.isNewline || ch == ":" || ch == "\0" { return "_" }
            return ch
        }
        let trimmed = String(safe).trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "." || trimmed == ".." {
            return "download"
        }
        return trimmed
    }
}

extension BrowserViewController: UIGestureRecognizerDelegate {
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer === nativeScrollPan {
            guard let webView else { return false }
            return canHandleNativeScroll(atWebViewPoint: gestureRecognizer.location(in: webView))
        }
        return true
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        // Allow `flingCatchRecognizer` to observe touchesBegan alongside `nativeScrollPan` and
        // `WKWebView` without delaying taps or pans. WebKit can see some moves
        // before cancellation, so the bridge also tells it when UIKit owns pans.
        if gestureRecognizer === flingCatchRecognizer || otherGestureRecognizer === flingCatchRecognizer {
            return true
        }
        return false
    }
}

extension BrowserViewController: UIScrollViewDelegate {
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollView.contentOffset != .zero {
            scrollView.setContentOffset(.zero, animated: false)
        }
    }
}

extension BrowserViewController: WKHTTPCookieStoreObserver {
    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        mirrorCookies(from: cookieStore)
    }
}

extension BrowserViewController: WKScriptMessageHandler {
    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard let raw = message.body as? String, !raw.isEmpty else { return }

        // Fast-path hot `view.*` messages (wheel/pointer/fling/rect) directly into Rust
        // without double-parsing JSON via Swift `JSONSerialization`.
        if !raw.hasPrefix("{\"type\":\"view.") {
            if let data = raw.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let kind = obj["type"] as? String
            {
                switch kind {
                case "nativeTouch.allow":
                    nativeTouchScrollAllowed = (obj["enabled"] as? Bool) ?? false
                    nativeScrollPan?.isEnabled = nativeTouchScrollAllowed
                    return
                case "clipboard.paste":
                    handleNativePaste()
                    return
                case "clipboard.write":
                    if let text = obj["text"] as? String {
                        UIPasteboard.general.string = text
                    }
                    return
                case "app.openExternal":
                    if let url = obj["url"] as? String {
                        openExternalUrl(url)
                    }
                    return
                case "app.focus":
                    authSession?.cancel()
                    authSession = nil
                    return
                case "download.reveal":
                    if let path = obj["path"] as? String {
                        shareDownload(atPath: path)
                    }
                    return
                default:
                    break
                }
            }
        }

        guard let host else { return }
        boostDisplayLink()
        raw.withCString { cstr in
            browsish_ios_on_js_message(host, cstr, raw.utf8.count)
        }
    }
}

extension BrowserViewController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        let isAttachment: Bool = {
            guard let http = navigationResponse.response as? HTTPURLResponse,
                  let disp = http.value(forHTTPHeaderField: "Content-Disposition")
            else { return false }
            return disp.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("attachment")
        }()
        if !navigationResponse.canShowMIMEType || isAttachment {
            decisionHandler(.download)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(
        _ webView: WKWebView,
        navigationAction: WKNavigationAction,
        didBecome download: WKDownload
    ) {
        download.delegate = self
        activeDownloads[ObjectIdentifier(download)] = (download, nil)
    }

    func webView(
        _ webView: WKWebView,
        navigationResponse: WKNavigationResponse,
        didBecome download: WKDownload
    ) {
        download.delegate = self
        activeDownloads[ObjectIdentifier(download)] = (download, nil)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        nativeTouchScrollAllowed = false
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        nativeTouchScrollAllowed = false
        metalView.isHidden = true
        let target = initialTargetUrl?.absoluteString ?? rootOrigin
        let escapedTarget = target
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let escapedMsg = error.localizedDescription
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let html = """
        <!doctype html>
        <html>
        <head>
        <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
        <style>
          body { margin:0; min-height:100dvh; display:flex; align-items:center; justify-content:center;
                 background:#070b14; color:#e2e8f0; font-family:-apple-system,sans-serif; padding:24px; }
          .card { max-width:340px; width:100%; background:#0d1424; border:1px solid #1e293b;
                  border-radius:16px; padding:24px; text-align:center; }
          h1 { margin:0 0 8px; font-size:18px; font-weight:600; }
          p { margin:0 0 18px; font-size:13px; color:#94a3b8; line-height:1.45; word-break:break-word; }
          a.btn { display:inline-block; padding:10px 20px; border-radius:10px; background:#38bdf8;
                  color:#070b14; font-weight:600; font-size:14px; text-decoration:none; }
        </style>
        </head>
        <body>
          <div class="card">
            <h1>Could not connect</h1>
            <p>\(escapedTarget)<br><br>\(escapedMsg)</p>
            <a class="btn" href="\(escapedTarget)">Retry</a>
          </div>
        </body>
        </html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }
}

extension BrowserViewController: WKDownloadDelegate {
    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let dest = uniqueDownloadURL(suggestedFilename: suggestedFilename)
        activeDownloads[ObjectIdentifier(download)] = (download, dest)
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        let dest = activeDownloads.removeValue(forKey: ObjectIdentifier(download))?.1
        guard let dest else { return }
        let detail: [String: String] = [
            "filename": dest.lastPathComponent,
            "path": dest.path,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: detail),
           let json = String(data: data, encoding: .utf8)
        {
            let script = "window.dispatchEvent(new CustomEvent('browsish:native-download-saved', { detail: \(json) }));"
            webView.evaluateJavaScript(script, completionHandler: nil)
        }
        shareDownload(atPath: dest.path)
    }

    func download(
        _ download: WKDownload,
        didFailWithError error: Error,
        resumeData: Data?
    ) {
        activeDownloads.removeValue(forKey: ObjectIdentifier(download))
    }
}

extension BrowserViewController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if url.absoluteString.hasPrefix(rootOrigin) {
                webView.load(navigationAction.request)
            } else {
                openExternalUrl(url.absoluteString)
            }
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: "Browsish", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: "Browsish", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = UIAlertController(title: prompt, message: nil, preferredStyle: .alert)
        alert.addTextField { tf in tf.text = defaultText }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        present(alert, animated: true)
    }
}

extension BrowserViewController: ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }
}
