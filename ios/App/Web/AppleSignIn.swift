import AuthenticationServices
import WebKit

/// WebKit's app-bound window cannot perform a third-party OAuth popup.
/// Return only the nonce-bound credential to the main Book Tracker document.
@MainActor
final class AppleSignIn: NSObject, WKScriptMessageHandlerWithReply,
    ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private var reply: (@MainActor (Any?, String?) -> Void)?
    private var anchor: UIWindow?
    private var controller: ASAuthorizationController?

    func userContentController(
        _ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor (Any?, String?) -> Void
    ) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "https",
              origin.host == "book.ankile.com", origin.port == 0 || origin.port == 443,
              let window = message.webView?.window, reply == nil,
              let nonce = message.body as? String, nonce.wholeMatch(of: #/[0-9a-f]{64}/#) != nil
        else { return replyHandler(nil, "Apple sign-in unavailable") }
        let request = ASAuthorizationAppleIDProvider().createRequest()
        request.requestedScopes = [.email]
        request.nonce = nonce
        let flow = ASAuthorizationController(authorizationRequests: [request])
        anchor = window
        reply = replyHandler
        controller = flow
        flow.presentationContextProvider = self
        flow.delegate = self
        flow.performRequests()
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor { anchor! }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        guard let account = authorization.credential as? ASAuthorizationAppleIDCredential,
              let token = account.identityToken else { return finish(nil, "Apple returned no credential") }
        finish(String(decoding: token, as: UTF8.self), nil)
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        if (error as? ASAuthorizationError)?.code == .canceled { finish("", nil) }
        else { finish(nil, "Apple sign-in failed") }
    }

    func cancel() {
        guard reply != nil else { return }
        finish(nil, "Apple sign-in cancelled")
    }

    private func finish(_ value: String?, _ error: String?) {
        let completion = reply
        reply = nil
        anchor = nil
        controller = nil
        completion?(value, error)
    }
}
