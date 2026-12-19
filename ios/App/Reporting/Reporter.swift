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
    /// `onExpire` runs on the main actor if the system revokes the time first.
    @MainActor func begin(_ name: String, onExpire: @escaping @MainActor () -> Void) -> () -> Void
}

extension BackgroundTaskRunner {
    @MainActor func begin(_ name: String) -> () -> Void {
        begin(name, onExpire: {})
    }
}

/// Posts token changes to the report endpoint. A change it could not deliver
/// stays queued, in order, and is retried when the network returns and on
/// foreground. Nothing is reported until a secret is registered.
@MainActor
final class Reporter {
    private static let encoder = JSONEncoder()
    private static let decoder = JSONDecoder()

    private let endpoint: URL
    private let session: URLSession
    private let identity: DeviceIdentity
    private let environment: String
    private let defaults: UserDefaults
    private let backgroundTask: BackgroundTaskRunner
    private let queueKey = "queuedReports"
    private var storedQueue: [QueuedReport]
    private var flushing = false
    private var inFlightEntry: QueuedReport?
    private var inFlightRequest: Task<Int?, Never>?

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
        if defaults.object(forKey: "reportQueue") != nil {
            defaults.removeObject(forKey: "reportQueue")
        }
        self.storedQueue = defaults.data(forKey: queueKey).map {
            try! Self.decoder.decode([QueuedReport].self, from: $0)
        } ?? []
    }

    private(set) var queue: [QueuedReport] {
        get { storedQueue }
        set {
            storedQueue = newValue
            defaults.set(try! Self.encoder.encode(newValue), forKey: queueKey)
        }
    }

    /// Queues the change for the registered account and sends the queue.
    /// Superseding idle entries for the same `pushToStartToken` or same
    /// single-activity `timerId` are coalesced in place; distinct changes keep
    /// their FIFO order.
    @discardableResult
    func report(_ change: ReportChange) -> Task<Void, Never> {
        precondition(!change.isEmpty)
        guard let registration = identity.registration else { return Task {} }
        let entry = QueuedReport(uid: registration.uid, change: change)
        if coalesceWaiting(entry) {
            log.info("reporter coalesced entry (queueDepth=\(self.queue.count))")
        } else {
            queue.append(entry)
        }
        return Task { await flush() }
    }

    /// Replaces an idle waiting entry for the same account when the new entry
    /// supersedes it (newer `pushToStartToken` or newer token for the same
    /// activity) without crossing any barrier (an intervening `ended` or
    /// multi-field snapshot entry). Never mutates the entry currently being sent.
    private func coalesceWaiting(_ entry: QueuedReport) -> Bool {
        let startIndex = (inFlightEntry != nil && queue.first == inFlightEntry) ? 1 : 0
        guard startIndex < queue.count else { return false }
        let change = entry.change
        if change.pushToStartToken != nil && change.activities.isEmpty && change.ended.isEmpty {
            for idx in stride(from: queue.count - 1, through: startIndex, by: -1) {
                let candidate = queue[idx]
                guard candidate.uid == entry.uid else { continue }
                if candidate.change.pushToStartToken != nil {
                    if candidate.change.activities.isEmpty && candidate.change.ended.isEmpty {
                        queue[idx] = entry
                        return true
                    }
                    return false
                }
            }
        } else if change.pushToStartToken == nil && change.ended.isEmpty && change.activities.count == 1 {
            let timerId = change.activities[0].timerId
            for idx in stride(from: queue.count - 1, through: startIndex, by: -1) {
                let candidate = queue[idx]
                guard candidate.uid == entry.uid else { continue }
                if candidate.change.ended.contains(timerId) {
                    return false
                }
                if candidate.change.activities.contains(where: { $0.timerId == timerId }) {
                    if candidate.change.pushToStartToken == nil
                        && candidate.change.ended.isEmpty
                        && candidate.change.activities.count == 1
                    {
                        queue[idx] = entry
                        return true
                    }
                    return false
                }
            }
        }
        return false
    }

    /// Drops the registration and tells the backend to delete this device.
    /// Changes still queued for that account are dropped unsent.
    @discardableResult
    func unregister() -> Task<Void, Never> {
        guard let registration = identity.registration else { return Task {} }
        identity.retireRegistration()
        queue.removeAll { $0.uid == registration.uid }
        return Task { await flush() }
    }

    /// Sends pending sign-outs, then queued changes oldest first, stopping at
    /// the first request that could not be delivered.
    func flush() async {
        guard !flushing, !(queue.isEmpty && identity.retired.isEmpty) else { return }
        flushing = true
        let end = backgroundTask.begin("liveactivity-report") { [weak self] in
            self?.inFlightRequest?.cancel()
        }
        defer {
            inFlightEntry = nil
            inFlightRequest = nil
            flushing = false
            end()
        }
        while true {
            if let registration = identity.retired.first {
                inFlightEntry = nil
                guard let status = await post(body(registration, change: nil)) else { return }
                switch status {
                case 204, 400, 401:
                    if status != 204 {
                        log.error("report endpoint answered \(status) to an unregister; dropping it")
                    }
                    identity.forgetRetired(registration)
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
            inFlightEntry = entry
            let status = await post(body(registration, change: entry.change))
            inFlightEntry = nil
            guard let status else { return }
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
        request.httpBody = try! Self.encoder.encode(body)
        let session = self.session
        let started = ContinuousClock.now
        let task = Task<Int?, Never> {
            do {
                let (_, response) = try await session.data(for: request)
                let status = (response as! HTTPURLResponse).statusCode
                let elapsedMs = Int((started.duration(to: .now) / .milliseconds(1)).rounded())
                log.info("reporter post finished in \(elapsedMs)ms (status=\(status))")
                return status
            } catch {
                let elapsedMs = Int((started.duration(to: .now) / .milliseconds(1)).rounded())
                log.info("report not delivered after \(elapsedMs)ms, will retry: \(error.localizedDescription)")
                return nil
            }
        }
        inFlightRequest = task
        let status = await task.value
        inFlightRequest = nil
        return status
    }
}
