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
    private let retryView = RetryView()
    /// The current page has said `hello`, so it listens for stop events.
    private var pageListening = false
    private var hasLoadedPage = false

    init(mode: Mode) {
        self.mode = mode
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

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

        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        // The site sets viewport-fit=cover and pads itself with env(safe-area-inset-*).
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isOpaque = false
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
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        load()
    }

    private func load() {
        retryView.isHidden = true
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
        hasLoadedPage = true
        #if DEBUG
        // Service workers run only on App-Bound Domains; log whether one controls the page.
        webView.evaluateJavaScript("navigator.serviceWorker ? String(!!navigator.serviceWorker.controller) : 'unavailable'") { result, error in
            let outcome = result.map { "\($0)" } ?? String(describing: error)
            log.info("service worker controls \(webView.url?.absoluteString ?? "", privacy: .public): \(outcome, privacy: .public)")
        }
        #endif
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        log.error("load failed: \(error.localizedDescription)")
        if (error as NSError).code == NSURLErrorCancelled { return }
        // Offline with nothing in the service worker cache.
        if !hasLoadedPage {
            retryView.isHidden = false
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        pageListening = false
        webView.reload()
    }
}

extension WebViewController: WKUIDelegate {
    /// `target=_blank` and `window.open`: same origin stays in the app,
    /// anything else goes to Safari.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isAppURL(url) {
                webView.load(navigationAction.request)
            } else {
                openOutside(url)
            }
        }
        return nil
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
