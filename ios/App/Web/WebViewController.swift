import UIKit
import WebKit

/// The whole app: a full-screen web view on https://book.ankile.com.
final class WebViewController: UIViewController {
    enum Mode {
        case site
        #if DEBUG
        /// The bundled bridge harness, chosen by the `-BridgeHarness` launch argument.
        case harness
        #endif

        static func fromLaunchArguments() -> Mode {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-BridgeHarness") { return .harness }
            #endif
            return .site
        }
    }

    private let mode: Mode
    private var webView: WKWebView!
    /// Held here: WKWebView keeps its UI delegate weakly.
    private var pageUI: PageUIDelegate!
    private let appleSignIn = AppleSignIn()
    private let retryView = RetryView()
    /// The current page has said `hello`, so it listens for stop events.
    private var pageListening = false
    private var hasLoadedPage = false
    private var hasEverLoadedPage = false
    private var loadStartedAt: ContinuousClock.Instant?
    private var needsReloadAfterTermination = false
    private var recentTerminationDates: [Date] = []
    private var lifecycleObservers: [NSObjectProtocol] = []

    private static let terminationWindowSeconds: TimeInterval = 15
    private static let maxTerminationsPerWindow = 3

    init(mode: Mode) {
        self.mode = mode
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    deinit {
        for observer in lifecycleObservers {
            NotificationCenter.default.removeObserver(observer)
        }
        if let webView {
            let controller = webView.configuration.userContentController
            controller.removeScriptMessageHandler(forName: "bookTracker", contentWorld: .page)
            controller.removeScriptMessageHandler(forName: "bookTrackerApple", contentWorld: .page)
        }
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func loadView() {
        let services = AppServices.shared!
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        // With WKAppBoundDomains in Info.plist, WebKit runs the service worker
        // and lets the shell evaluate JavaScript (the stop event) only when
        // the web view is limited to those domains.
        configuration.limitsNavigationsToAppBoundDomains = true
        let bridge = BridgeHandler(
            services: services,
            appIsInBackground: { UIApplication.shared.applicationState == .background }
        ) { [weak self] in
            self?.pageListening = true
        }
        configuration.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "bookTracker")

        configuration.userContentController.addScriptMessageHandler(
            appleSignIn, contentWorld: .page, name: "bookTrackerApple")
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        pageUI = PageUIDelegate(host: self) { [weak self] request in
            guard let self, let url = request.url else { return }
            if isAppURL(url) {
                webView.load(request)
            } else {
                openOutside(url)
            }
        }
        webView.uiDelegate = pageUI
        webView.allowsBackForwardNavigationGestures = true
        // The site sets viewport-fit=cover and pads itself with env(safe-area-inset-*).
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        // Keep the web view opaque so CoreAnimation avoids full-screen alpha
        // blending every frame; underPageBackgroundColor still colors overscroll.
        webView.backgroundColor = .theme
        webView.scrollView.backgroundColor = .theme
        webView.underPageBackgroundColor = .theme
        #if DEBUG
        webView.isInspectable = true
        #endif

        let root = UIView()
        root.backgroundColor = .theme
        webView.translatesAutoresizingMaskIntoConstraints = false
        retryView.translatesAutoresizingMaskIntoConstraints = false
        retryView.isHidden = true
        retryView.onRetry = { [weak self] in self?.load() }
        root.addSubview(webView)
        root.addSubview(retryView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: root.topAnchor),
            webView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            retryView.topAnchor.constraint(equalTo: root.topAnchor),
            retryView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            retryView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            retryView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
        ])
        view = root

        services.inbox.onStop = { [weak self] request in
            self?.deliverStop(request)
        }
        lifecycleObservers = [
            UIApplication.willEnterForegroundNotification,
            UIApplication.didBecomeActiveNotification,
        ].map { name in
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    guard let self, self.needsReloadAfterTermination else { return }
                    self.needsReloadAfterTermination = false
                    self.reloadAfterTermination()
                }
            }
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        load()
    }

    private func load(resetTerminationHistory: Bool = true) {
        retryView.isHidden = true
        needsReloadAfterTermination = false
        loadStartedAt = .now
        if resetTerminationHistory {
            recentTerminationDates.removeAll()
        }
        switch mode {
        case .site:
            webView.load(URLRequest(url: AppOrigin.url))
        #if DEBUG
        case .harness:
            // Served as the app's origin, so it passes the same origin check as the site.
            let url = Bundle.main.url(forResource: "harness", withExtension: "html")!
            let html = try! String(contentsOf: url, encoding: .utf8)
            var base = URLComponents(url: AppOrigin.url.appendingPathComponent("__native-harness"), resolvingAgainstBaseURL: false)!
            // -BridgeHarnessAutostart: the harness starts a timer once loaded,
            // for driving it without taps.
            if ProcessInfo.processInfo.arguments.contains("-BridgeHarnessAutostart") {
                base.query = "autostart"
            }
            webView.loadHTMLString(html, baseURL: base.url!)
        #endif
        }
    }

    /// A page that already said `hello` gets the event; one still loading
    /// picks the request up from the `hello` reply's `pendingStop`.
    private func deliverStop(_ request: StopRequest) {
        guard pageListening else { return }
        var detail = request.jsonObject
        detail["v"] = 1
        detail["type"] = "stop"
        webView.callAsyncJavaScript(
            "window.dispatchEvent(new CustomEvent('booktracker-native', {detail}))",
            arguments: ["detail": detail],
            in: nil,
            in: .page
        ) { result in
            // The request stays in the inbox, so the next `hello` hands it over.
            if case .failure(let error) = result {
                log.error("stop event not delivered: \(error.localizedDescription)")
            }
        }
    }

    private func isAppURL(_ url: URL) -> Bool {
        url.scheme == "https" && url.host == AppOrigin.host
    }

    private func openOutside(_ url: URL) {
        UIApplication.shared.open(url)
    }
}

extension WebViewController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
        let url = navigationAction.request.url!
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        switch url.scheme {
        case "https", "http":
            // Other origins in subframes (reCAPTCHA for App Check) load in place.
            if isMainFrame && !isAppURL(url) {
                openOutside(url)
                decisionHandler(.cancel)
            } else {
                decisionHandler(.allow)
            }
        case "about", "blob", "data":
            decisionHandler(.allow)
        default:
            // mailto:, tel: and friends.
            openOutside(url)
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        pageListening = false
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let firstLoad = !hasEverLoadedPage
        hasLoadedPage = true
        hasEverLoadedPage = true
        if let started = loadStartedAt {
            loadStartedAt = nil
            let elapsedMs = Int((started.duration(to: .now) / .milliseconds(1)).rounded())
            log.info("page load finished in \(elapsedMs)ms (firstLoad=\(firstLoad))")
        }
        #if DEBUG
        // Service workers run only on App-Bound Domains; log whether one controls the page.
        webView.evaluateJavaScript("navigator.serviceWorker ? String(!!navigator.serviceWorker.controller) : 'unavailable'") { result, error in
            let outcome = result.map { "\($0)" } ?? String(describing: error)
            log.info("service worker controls \(webView.url?.absoluteString ?? "", privacy: .public): \(outcome, privacy: .public)")
        }
        #endif
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        loadStartedAt = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        loadStartedAt = nil
        log.error("load failed: \(error.localizedDescription)")
        if (error as NSError).code == NSURLErrorCancelled { return }
        // Offline with nothing in the service worker cache.
        if !hasLoadedPage {
            retryView.isHidden = false
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        pageListening = false
        hasLoadedPage = false
        appleSignIn.cancel()
        let isBackground = UIApplication.shared.applicationState == .background
        log.info("web content terminated (background=\(isBackground))")
        if isBackground {
            needsReloadAfterTermination = true
            return
        }
        reloadAfterTermination()
    }

    private func reloadAfterTermination() {
        let now = Date()
        let cutoff = now.addingTimeInterval(-Self.terminationWindowSeconds)
        recentTerminationDates.removeAll { $0 < cutoff }
        recentTerminationDates.append(now)
        if recentTerminationDates.count > Self.maxTerminationsPerWindow {
            log.error("web content process terminated repeatedly; waiting for user retry")
            retryView.isHidden = false
            return
        }
        // WebKit clears `webView.url` after the termination callback returns,
        // so use `reload()` directly to restore the current back-forward item,
        // falling back to a fresh load only when WebKit has nothing to reload.
        loadStartedAt = .now
        let usedBackForward = webView.reload() != nil
        log.info("reloading after termination (backForward=\(usedBackForward), recentCount=\(self.recentTerminationDates.count))")
        if !usedBackForward {
            load(resetTerminationHistory: false)
        }
    }
}

/// Shown when the first load fails and nothing is cached.
final class RetryView: UIView {
    var onRetry: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .theme
        let label = UILabel()
        label.text = "Can't reach Book Tracker.\nCheck your connection."
        label.numberOfLines = 0
        label.textAlignment = .center
        label.textColor = .white
        label.font = .preferredFont(forTextStyle: .headline)
        var config = UIButton.Configuration.filled()
        config.title = "Try again"
        config.baseBackgroundColor = .white
        config.baseForegroundColor = .theme
        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in self?.onRetry?() })
        let stack = UIStackView(arrangedSubviews: [label, button])
        stack.axis = .vertical
        stack.spacing = 20
        stack.alignment = .center
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: layoutMarginsGuide.leadingAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}
