import UIKit
import WebKit

/// The web view's UI delegate: new windows and the page's dialogs. Its own
/// object, not the view controller, so a test can attach it to a web view
/// and check that WebKit calls it.
final class PageUIDelegate: NSObject, WKUIDelegate {
    private weak var host: UIViewController?
    private let openWindow: (URLRequest) -> Void

    /// `openWindow` gets each `target=_blank` or `window.open` request.
    init(host: UIViewController, openWindow: @escaping (URLRequest) -> Void) {
        self.host = host
        self.openWindow = openWindow
    }

    /// `target=_blank` and `window.open`: same origin stays in the app,
    /// anything else goes to Safari (openWindow decides).
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        openWindow(navigationAction.request)
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        guard let host else { return completionHandler() }
        JavaScriptDialog.present(message: message, cancellable: false, over: host) { _ in completionHandler() }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        guard let host else { return completionHandler(false) }
        JavaScriptDialog.present(message: message, cancellable: true, over: host, answer: completionHandler)
    }
}
