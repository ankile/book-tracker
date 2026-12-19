import WebKit

/// The `bookTracker` script message handler. Replies resolve the page's
/// `postMessage` promise; errors reject it.
@MainActor
final class BridgeHandler: NSObject, WKScriptMessageHandlerWithReply {
    private let services: AppServices
    private let appIsInBackground: () -> Bool
    /// Called on `hello`: the current page can now receive stop events.
    private let onHello: () -> Void

    init(services: AppServices, appIsInBackground: @escaping () -> Bool, onHello: @escaping () -> Void) {
        self.services = services
        self.appIsInBackground = appIsInBackground
        self.onHello = onHello
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
    ) {
        let origin = message.frameInfo.securityOrigin
        guard AppOrigin.isAppOrigin(protocol: origin.protocol, host: origin.host, port: origin.port) else {
            log.error("bridge message from \(origin.protocol)://\(origin.host) refused")
            replyHandler(nil, "origin not allowed")
            return
        }
        let decoded: BridgeMessage
        do {
            decoded = try BridgeMessage.decode(message.body)
        } catch {
            log.error("bridge message refused: \(String(describing: error))")
            replyHandler(nil, String(describing: error))
            return
        }
        replyHandler(handle(decoded), nil)
    }

    func handle(_ message: BridgeMessage) -> [String: Any] {
        switch message {
        case .hello:
            onHello()
            let registeredUid = services.identity.registration?.uid
            let pendingStop = services.inbox.pending?.jsonObject
            log.info("bridge hello (registered=\(registeredUid != nil), pendingStop=\(pendingStop != nil))")
            return [
                "deviceId": services.identity.deviceId,
                "registeredUid": registeredUid ?? NSNull(),
                "environment": BuildEnvironment.name,
                "pendingStop": pendingStop ?? NSNull(),
            ]
        case .register(let uid, let secret):
            services.identity.register(uid: uid, secret: secret)
            let snapshot = services.activities.snapshot()
            if !snapshot.isEmpty {
                services.reporter.report(snapshot)
            }
        case .timer(_, let timer):
            // The page keeps running for a moment after the app leaves the
            // foreground. What it says then would be held, stale, for as long
            // as the app is suspended.
            if !appIsInBackground() {
                services.activities.setDesired(timer)
            }
            return ["registeredUid": services.identity.registration?.uid ?? NSNull()]
        case .stopHandled(let timerId):
            services.inbox.handled(timerId: timerId)
            services.activities.stopHandled(timerId: timerId)
        case .signedOut:
            services.reporter.unregister()
            services.activities.endAll()
            services.inbox.clear()
        }
        return [:]
    }
}
