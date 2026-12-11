import Foundation

struct ReportedActivity: Codable, Equatable {
    let timerId: String
    let updateToken: String?

    /// `updateToken` is always present, `null` until the activity has a token.
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(timerId, forKey: .timerId)
        try c.encode(updateToken, forKey: .updateToken)
    }
}

/// What changed since the last report. Empty fields are left out of the body.
struct ReportChange: Equatable {
    var pushToStartToken: String?
    var activities: [ReportedActivity] = []
    var ended: [String] = []
    var unregister = false

    var isEmpty: Bool {
        pushToStartToken == nil && activities.isEmpty && ended.isEmpty && !unregister
    }
}

/// The report endpoint's request body (docs/ios-live-activity.md).
struct ReportBody: Codable, Equatable {
    var v = 1
    let uid: String
    let deviceId: String
    let secret: String
    let environment: String
    let pushToStartToken: String?
    let activities: [ReportedActivity]?
    let ended: [String]?
    let unregister: Bool?
}

protocol BackgroundTaskRunner {
    /// Asks for background time; call the returned closure when done.
    @MainActor func begin(_ name: String) -> () -> Void
}

/// Posts token changes to the report endpoint. A body it could not deliver
/// stays queued, in order, and is retried when the network returns and on
/// foreground. Nothing is reported until a secret is registered.
@MainActor
final class Reporter {
    private let endpoint: URL
    private let session: URLSession
    private let identity: DeviceIdentity
    private let environment: String
    private let defaults: UserDefaults
    private let backgroundTask: BackgroundTaskRunner
    private let queueKey = "reportQueue"
    private var flushing = false

    init(
        endpoint: URL,
        session: URLSession,
        identity: DeviceIdentity,
        environment: String,
        defaults: UserDefaults,
        backgroundTask: BackgroundTaskRunner
    ) {
        self.endpoint = endpoint
        self.session = session
        self.identity = identity
        self.environment = environment
        self.defaults = defaults
        self.backgroundTask = backgroundTask
    }

    private(set) var queue: [ReportBody] {
        get {
            defaults.data(forKey: queueKey).map { try! JSONDecoder().decode([ReportBody].self, from: $0) } ?? []
        }
        set {
            defaults.set(try! JSONEncoder().encode(newValue), forKey: queueKey)
        }
    }

    /// Queues the change under the current registration and sends the queue.
    /// The returned task is the send attempt.
    @discardableResult
    func report(_ change: ReportChange) -> Task<Void, Never> {
        precondition(!change.isEmpty)
        guard let registration = identity.registration else { return Task {} }
        queue.append(ReportBody(
            uid: registration.uid,
            deviceId: identity.deviceId,
            secret: registration.secret,
            environment: environment,
            pushToStartToken: change.pushToStartToken,
            activities: change.activities.isEmpty ? nil : change.activities,
            ended: change.ended.isEmpty ? nil : change.ended,
            unregister: change.unregister ? true : nil
        ))
        return Task { await flush() }
    }

    /// Sends queued bodies oldest first, stopping at the first one that could
    /// not be delivered.
    func flush() async {
        guard !flushing, !queue.isEmpty else { return }
        flushing = true
        let end = backgroundTask.begin("liveactivity-report")
        defer {
            flushing = false
            end()
        }
        while let body = queue.first {
            var request = URLRequest(url: endpoint)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try! JSONEncoder().encode(body)
            let status: Int
            do {
                let (_, response) = try await session.data(for: request)
                status = (response as! HTTPURLResponse).statusCode
            } catch {
                log.info("report not delivered, will retry: \(error.localizedDescription)")
                return
            }
            switch status {
            case 204:
                queue.removeFirst()
            case 400:
                log.error("report endpoint rejected a malformed body; dropping it")
                queue.removeFirst()
            case 401:
                log.info("report endpoint does not know this device; dropping the registration")
                if identity.registration?.secret == body.secret {
                    identity.dropRegistration()
                }
                queue.removeAll { $0.secret == body.secret }
            default:
                log.error("report endpoint answered \(status), will retry")
                return
            }
        }
    }
}
