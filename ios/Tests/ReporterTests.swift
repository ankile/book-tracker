import XCTest
@testable import BookTracker

/// Answers every request with the next scripted outcome and records the bodies.
final class StubProtocol: URLProtocol {
    enum Outcome {
        case status(Int)
        case offline
    }

    nonisolated(unsafe) static var outcomes: [Outcome] = []
    nonisolated(unsafe) static var bodies: [[String: Any]] = []
    /// Runs on the main actor while the next request is out, before it is answered.
    nonisolated(unsafe) static var whileSending: (@MainActor () -> Void)?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let stream = request.httpBodyStream!
        stream.open()
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(buffer, count: n)
        }
        stream.close()
        Self.bodies.append(try! JSONSerialization.jsonObject(with: data) as! [String: Any])
        if let whileSending = Self.whileSending {
            Self.whileSending = nil
            DispatchQueue.main.sync { MainActor.assumeIsolated { whileSending() } }
        }
        // An unscripted request fails as offline, so the test's assertions
        // on what was sent and kept report it.
        switch Self.outcomes.isEmpty ? .offline : Self.outcomes.removeFirst() {
        case .offline:
            client!.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
        case .status(let code):
            let response = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: nil, headerFields: nil)!
            client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client!.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {}
}

final class MemoryStore: SecretStore {
    var items: [String: String] = [:]
    var reads = 0
    func read(_ account: String) -> String? {
        reads += 1
        return items[account]
    }
    func write(_ account: String, _ value: String) { items[account] = value }
    func delete(_ account: String) { items[account] = nil }
}

struct NoBackgroundTask: BackgroundTaskRunner {
    func begin(_ name: String, onExpire: @escaping @MainActor () -> Void) -> () -> Void { {} }
}

@MainActor
final class ReporterTests: XCTestCase {
    private var store: MemoryStore!
    private var identity: DeviceIdentity!
    private var suiteName: String!
    private var defaults: UserDefaults!
    private var reporter: Reporter!

    override func setUp() async throws {
        StubProtocol.outcomes = []
        StubProtocol.bodies = []
        StubProtocol.whileSending = nil
        store = MemoryStore()
        identity = DeviceIdentity(store: store)
        suiteName = "ReporterTests-\(UUID())"
        defaults = UserDefaults(suiteName: suiteName)!
        reporter = makeReporter()
    }

    private func makeReporter() -> Reporter {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        return Reporter(
            endpoint: URL(string: "https://report.invalid/liveactivity-report")!,
            session: URLSession(configuration: configuration),
            identity: identity,
            environment: "development",
            defaults: defaults,
            backgroundTask: NoBackgroundTask()
        )
    }

    private let token = ReportChange(pushToStartToken: "abcd")
    private let shown = ReportChange(activities: [ReportedActivity(timerId: "t1", updateToken: nil)])

    /// Whether the string is anywhere in what the reporter stored.
    private func stored(_ string: String) -> Bool {
        let domain = defaults.persistentDomain(forName: suiteName) ?? [:]
        let data = try! PropertyListSerialization.data(fromPropertyList: domain, format: .binary, options: 0)
        return data.range(of: Data(string.utf8)) != nil
    }

    func testReportsNothingUntilRegistered() async {
        await reporter.report(token).value
        await reporter.flush()
        XCTAssertEqual(reporter.queue, [])
        XCTAssertTrue(StubProtocol.bodies.isEmpty)
    }

    func testSendsTheContractBody() async {
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.status(204)]
        await reporter.report(shown).value
        XCTAssertEqual(StubProtocol.bodies.count, 1)
        let body = StubProtocol.bodies[0]
        XCTAssertEqual(body["v"] as? Int, 1)
        XCTAssertEqual(body["uid"] as? String, "u1")
        XCTAssertEqual(body["secret"] as? String, "s1")
        XCTAssertEqual(body["deviceId"] as? String, identity.deviceId)
        XCTAssertEqual(body["environment"] as? String, "development")
        let activity = (body["activities"] as! [[String: Any]])[0]
        XCTAssertEqual(activity["timerId"] as? String, "t1")
        XCTAssertTrue(activity["updateToken"] is NSNull, "updateToken is an explicit null")
        XCTAssertNil(body["pushToStartToken"])
        XCTAssertNil(body["ended"])
        XCTAssertNil(body["unregister"])
        XCTAssertEqual(reporter.queue, [])
    }

    func testQueuesTheUidAndChangeButNeverTheSecret() async {
        identity.register(uid: "u1", secret: "s3cret-value")
        await reporter.report(shown).value
        XCTAssertEqual(reporter.queue, [QueuedReport(uid: "u1", change: shown)])
        XCTAssertTrue(stored("t1"), "the queue is stored")
        XCTAssertFalse(stored("s3cret-value"))
    }

    func testQueuesWhileOfflineAndRetriesInOrder() async {
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.offline, .offline]
        await reporter.report(token).value
        await reporter.report(ReportChange(ended: ["t1"])).value
        XCTAssertEqual(reporter.queue.count, 2, "nothing delivered, both kept")
        XCTAssertEqual(
            StubProtocol.bodies.map { $0["pushToStartToken"] as? String }, ["abcd", "abcd"],
            "each attempt retries the oldest change and stops at its failure"
        )

        // The queue survives a relaunch.
        reporter = makeReporter()
        StubProtocol.bodies = []
        StubProtocol.outcomes = [.status(204), .status(204)]
        await reporter.flush()
        XCTAssertEqual(reporter.queue, [])
        XCTAssertEqual(StubProtocol.bodies.map { $0["pushToStartToken"] as? String }, ["abcd", nil])
        XCTAssertEqual(StubProtocol.bodies[1]["ended"] as? [String], ["t1"])
    }

    func testDropsTheFirstReleasesQueueUnread() async {
        // That release queued whole bodies, secret included.
        defaults.set(Data(#"[{"v":1,"uid":"u1","secret":"s1"}]"#.utf8), forKey: "reportQueue")
        reporter = makeReporter()
        XCTAssertNil(defaults.object(forKey: "reportQueue"))
        XCTAssertFalse(stored("s1"))
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.status(204)]
        await reporter.report(token).value
        XCTAssertEqual(StubProtocol.bodies.map { $0["pushToStartToken"] as? String }, ["abcd"])
    }

    func testDropsAChangeQueuedForAnotherAccountUnsent() async {
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.offline, .status(204)]
        await reporter.report(token).value
        identity.register(uid: "u2", secret: "s2")
        await reporter.report(shown).value
        XCTAssertEqual(StubProtocol.bodies.map { $0["uid"] as? String }, ["u1", "u2"])
        XCTAssertEqual(StubProtocol.bodies[1]["secret"] as? String, "s2")
        XCTAssertNil(StubProtocol.bodies[1]["pushToStartToken"], "u1's change is not sent as u2's")
        XCTAssertEqual(reporter.queue, [])
    }

    func testDropsQueuedChangesWhenNothingIsRegistered() async {
        identity.register(uid: "u1", secret: "s1")
        await reporter.report(token).value
        identity.dropRegistration()
        await reporter.flush()
        XCTAssertEqual(StubProtocol.bodies.count, 1, "only the first, offline attempt")
        XCTAssertEqual(reporter.queue, [])
    }

    func testServerErrorKeepsTheQueue() async {
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.status(503)]
        await reporter.report(token).value
        XCTAssertEqual(reporter.queue.count, 1)
        XCTAssertNotNil(identity.registration)
    }

    func testUnauthorizedDropsTheRegistrationAndItsQueue() async {
        identity.register(uid: "u1", secret: "s1")
        let deviceId = identity.deviceId
        StubProtocol.outcomes = [.offline, .status(401)]
        await reporter.report(token).value
        await reporter.report(shown).value
        XCTAssertNil(identity.registration)
        XCTAssertEqual(identity.deviceId, deviceId, "the device id stays")
        XCTAssertEqual(reporter.queue, [])
        XCTAssertEqual(StubProtocol.bodies.count, 2, "the second change is dropped unsent")
    }

    func testUnauthorizedKeepsARegistrationReplacedWhileTheRequestWasOut() async {
        identity.register(uid: "u1", secret: "old")
        StubProtocol.outcomes = [.status(401), .status(204)]
        StubProtocol.whileSending = { self.identity.register(uid: "u1", secret: "new") }
        await reporter.report(token).value
        XCTAssertEqual(identity.registration, Registration(uid: "u1", secret: "new"))
        XCTAssertEqual(reporter.queue, [])
        XCTAssertEqual(
            StubProtocol.bodies.map { $0["secret"] as? String }, ["old", "new"],
            "the change is sent again under the new registration"
        )
    }

    func testMalformedBodyIsDroppedAndTheRestSent() async {
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.offline, .status(400), .status(204)]
        await reporter.report(token).value
        await reporter.report(shown).value
        XCTAssertEqual(StubProtocol.bodies.count, 3)
        XCTAssertEqual(reporter.queue, [])
        XCTAssertNotNil(identity.registration)
    }

    func testUnregisterDropsTheRegistrationAtOnceAndSendsItsSecret() async {
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.status(204)]
        let sent = reporter.unregister()
        XCTAssertNil(identity.registration, "dropped before the request is answered")
        await sent.value
        XCTAssertEqual(StubProtocol.bodies.count, 1)
        let body = StubProtocol.bodies[0]
        XCTAssertEqual(body["uid"] as? String, "u1")
        XCTAssertEqual(body["secret"] as? String, "s1")
        XCTAssertEqual(body["deviceId"] as? String, identity.deviceId)
        XCTAssertEqual(body["unregister"] as? Bool, true)
        XCTAssertNil(body["activities"])
        XCTAssertEqual(identity.retired, [])
    }

    func testUndeliveredUnregisterWaitsInTheKeychainAndSurvivesARelaunch() async {
        identity.register(uid: "u1", secret: "s1")
        await reporter.unregister().value
        XCTAssertEqual(identity.retired, [Registration(uid: "u1", secret: "s1")])
        XCTAssertFalse(stored("s1"), "never in UserDefaults")

        // A relaunched app reads it back from the Keychain and sends it.
        identity = DeviceIdentity(store: store)
        reporter = makeReporter()
        StubProtocol.outcomes = [.status(204)]
        await reporter.flush()
        XCTAssertEqual(StubProtocol.bodies.map { $0["unregister"] as? Bool }, [true, true])
        XCTAssertEqual(StubProtocol.bodies[1]["secret"] as? String, "s1")
        XCTAssertEqual(identity.retired, [])
        XCTAssertNil(store.items["retired"])
    }

    func testUnregisterDropsChangesQueuedForThatAccount() async {
        identity.register(uid: "u1", secret: "s1")
        await reporter.report(token).value
        await reporter.unregister().value
        identity.register(uid: "u1", secret: "s2")
        StubProtocol.bodies = []
        StubProtocol.outcomes = [.status(204), .status(204)]
        await reporter.flush()
        XCTAssertEqual(StubProtocol.bodies.count, 1, "the token queued before the sign-out is not sent")
        XCTAssertEqual(StubProtocol.bodies[0]["secret"] as? String, "s1")
        XCTAssertEqual(StubProtocol.bodies[0]["unregister"] as? Bool, true)
    }

    func testUnauthorizedUnregisterIsDroppedAndKeepsANewRegistration() async {
        identity.register(uid: "u1", secret: "s1")
        await reporter.unregister().value
        identity.register(uid: "u1", secret: "s2")
        StubProtocol.outcomes = [.status(401), .status(204)]
        await reporter.report(token).value
        XCTAssertEqual(identity.retired, [])
        XCTAssertEqual(identity.registration, Registration(uid: "u1", secret: "s2"))
        XCTAssertEqual(StubProtocol.bodies.map { $0["secret"] as? String }, ["s1", "s1", "s2"])
        XCTAssertEqual(reporter.queue, [])
    }

    func testSignOutWhileAChangeIsOut() async {
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.status(204), .status(204)]
        StubProtocol.whileSending = { self.reporter.unregister() }
        await reporter.report(token).value
        XCTAssertEqual(StubProtocol.bodies.map { $0["unregister"] as? Bool }, [nil, true])
        XCTAssertEqual(reporter.queue, [])
        XCTAssertEqual(identity.retired, [])
    }

    func testDeviceIdentityCachesKeychainReadsInMemory() {
        identity.register(uid: "u1", secret: "s1")
        _ = identity.deviceId
        _ = identity.retired
        let readsAfterWarm = store.reads
        for _ in 0..<5 {
            XCTAssertEqual(identity.registration, Registration(uid: "u1", secret: "s1"))
            _ = identity.deviceId
            XCTAssertEqual(identity.retired, [])
        }
        XCTAssertEqual(store.reads, readsAfterWarm, "repeated accesses use the in-memory cache")
    }

    func testCoalescesSupersedingIdleTokenAndActivityUpdates() async {
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.offline, .offline, .offline, .offline]
        await reporter.report(ReportChange(pushToStartToken: "aa")).value
        await reporter.report(ReportChange(pushToStartToken: "bb")).value
        await reporter.report(ReportChange(activities: [ReportedActivity(timerId: "t1", updateToken: nil)])).value
        await reporter.report(ReportChange(activities: [ReportedActivity(timerId: "t1", updateToken: "0a")])).value
        XCTAssertEqual(reporter.queue, [
            QueuedReport(uid: "u1", change: ReportChange(pushToStartToken: "bb")),
            QueuedReport(uid: "u1", change: ReportChange(activities: [ReportedActivity(timerId: "t1", updateToken: "0a")])),
        ])
    }

    func testDoesNotCoalesceActivityAcrossAnInterveningEndedBarrier() async {
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.offline, .offline, .offline]
        let first = ReportChange(activities: [ReportedActivity(timerId: "t1", updateToken: "aa")])
        let ended = ReportChange(ended: ["t1"])
        let replacement = ReportChange(activities: [ReportedActivity(timerId: "t1", updateToken: "bb")])
        await reporter.report(first).value
        await reporter.report(ended).value
        await reporter.report(replacement).value
        XCTAssertEqual(reporter.queue, [
            QueuedReport(uid: "u1", change: first),
            QueuedReport(uid: "u1", change: ended),
            QueuedReport(uid: "u1", change: replacement),
        ])
    }

    func testDeviceIdentityHydratesFromPreloadedBatchWithZeroFurtherReads() {
        let batchStore = MemoryStore()
        let preloaded = [
            "deviceId": "dev-123",
            "registeredUid": "u1",
            "secret": "sec-456",
        ]
        let preloadedIdentity = DeviceIdentity(store: batchStore, preloaded: preloaded)
        XCTAssertEqual(preloadedIdentity.deviceId, "dev-123")
        XCTAssertEqual(preloadedIdentity.registration, Registration(uid: "u1", secret: "sec-456"))
        XCTAssertEqual(preloadedIdentity.retired, [])
        XCTAssertEqual(batchStore.reads, 0, "preloaded batch avoids per-account Keychain reads")
    }
}
