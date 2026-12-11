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
struct ReportChange: Codable, Equatable {
    var pushToStartToken: String?
    var activities: [ReportedActivity] = []
    var ended: [String] = []

    var isEmpty: Bool {
        pushToStartToken == nil && activities.isEmpty && ended.isEmpty
    }
}

/// A change waiting to be sent, and the account it was meant for. It holds no
/// secret: that is read from the Keychain when the change is sent.
struct QueuedReport: Codable, Equatable {
    let uid: String
    let change: ReportChange
}

/// The report endpoint's request body (docs/ios-live-activity.md).
struct ReportBody: Encodable, Equatable {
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

/// Posts token changes to the report endpoint. A change it could not deliver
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
    private let queueKey = "queuedReports"
    private var flushing = false

    /// Sign-outs not yet delivered, with the secret each must be sent with.
    /// Kept in memory only, so the secret never reaches storage after the
    /// Keychain lets go of it; one still here when the app is terminated is lost.
    private(set) var unregisters: [Registration] = []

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
        // The first release queued whole request bodies, secret included,
        // under this key. They are never read.
        defaults.removeObject(forKey: "reportQueue")
    }

    private(set) var queue: [QueuedReport] {
        get {
            defaults.data(forKey: queueKey).map { try! JSONDecoder().decode([QueuedReport].self, from: $0) } ?? []
        }
        set {
            defaults.set(try! JSONEncoder().encode(newValue), forKey: queueKey)
        }
    }

    /// Queues the change for the registered account and sends the queue.
    /// The returned task is the send attempt.
    @discardableResult
    func report(_ change: ReportChange) -> Task<Void, Never> {
        precondition(!change.isEmpty)
        guard let registration = identity.registration else { return Task {} }
        queue.append(QueuedReport(uid: registration.uid, change: change))
        return Task { await flush() }
    }

    /// Drops the registration and tells the backend to delete this device.
    /// Changes still queued for that account are dropped unsent.
    @discardableResult
    func unregister() -> Task<Void, Never> {
        guard let registration = identity.registration else { return Task {} }
        identity.dropRegistration()
        queue.removeAll { $0.uid == registration.uid }
        unregisters.append(registration)
        return Task { await flush() }
    }

    /// Sends pending sign-outs, then queued changes oldest first, stopping at
    /// the first request that could not be delivered.
    func flush() async {
        guard !flushing, !(queue.isEmpty && unregisters.isEmpty) else { return }
        flushing = true
        let end = backgroundTask.begin("liveactivity-report")
        defer {
            flushing = false
            end()
        }
        while true {
            if let registration = unregisters.first {
                guard let status = await post(body(registration, change: nil)) else { return }
                switch status {
                case 204, 400, 401:
                    if status != 204 {
                        log.error("report endpoint answered \(status) to an unregister; dropping it")
                    }
                    unregisters.removeFirst()
                default:
                    log.error("report endpoint answered \(status), will retry")
                    return
                }
                continue
            }
            guard let entry = queue.first else { return }
            guard let registration = identity.registration, registration.uid == entry.uid else {
                // Queued for an account this device no longer reports for.
                queue.removeFirst()
                continue
            }
            guard let status = await post(body(registration, change: entry.change)) else { return }
            switch status {
            case 204, 400:
                if status == 400 {
                    log.error("report endpoint rejected a malformed body; dropping it")
                }
                // A sign-out while the request was out removes the entry itself.
                if queue.first == entry {
                    queue.removeFirst()
                }
            case 401:
                // A registration replaced while the request was out is left
                // alone: the entry is sent again under it, or dropped above.
                if identity.registration == registration {
                    log.info("report endpoint does not know this device; dropping the registration")
                    identity.dropRegistration()
                    queue.removeAll { $0.uid == registration.uid }
                }
            default:
                log.error("report endpoint answered \(status), will retry")
                return
            }
        }
    }

    private func body(_ registration: Registration, change: ReportChange?) -> ReportBody {
        ReportBody(
            uid: registration.uid,
            deviceId: identity.deviceId,
            secret: registration.secret,
            environment: environment,
            pushToStartToken: change?.pushToStartToken,
            activities: change.flatMap { $0.activities.isEmpty ? nil : $0.activities },
            ended: change.flatMap { $0.ended.isEmpty ? nil : $0.ended },
            unregister: change == nil ? true : nil
        )
    }

    /// The response status, or nil when the request did not get one.
    private func post(_ body: ReportBody) async -> Int? {
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try! JSONEncoder().encode(body)
        do {
            let (_, response) = try await session.data(for: request)
            return (response as! HTTPURLResponse).statusCode
        } catch {
            log.info("report not delivered, will retry: \(error.localizedDescription)")
            return nil
        }
    }
}
