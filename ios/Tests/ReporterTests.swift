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
    func read(_ account: String) -> String? { items[account] }
    func write(_ account: String, _ value: String) { items[account] = value }
    func delete(_ account: String) { items[account] = nil }
}

struct NoBackgroundTask: BackgroundTaskRunner {
    func begin(_ name: String) -> () -> Void { {} }
}

@MainActor
final class ReporterTests: XCTestCase {
    private var store: MemoryStore!
    private var identity: DeviceIdentity!
    private var defaults: UserDefaults!
    private var reporter: Reporter!

    override func setUp() async throws {
        StubProtocol.outcomes = []
        StubProtocol.bodies = []
        store = MemoryStore()
        identity = DeviceIdentity(store: store)
        defaults = UserDefaults(suiteName: "ReporterTests-\(UUID())")!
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

    func testQueuesWhileOfflineAndRetriesInOrder() async {
        identity.register(uid: "u1", secret: "s1")
        StubProtocol.outcomes = [.offline, .offline]
        await reporter.report(token).value
        await reporter.report(ReportChange(ended: ["t1"])).value
        XCTAssertEqual(reporter.queue.count, 2, "nothing delivered, both kept")
        XCTAssertEqual(
            StubProtocol.bodies.map { $0["pushToStartToken"] as? String }, ["abcd", "abcd"],
            "each attempt retries the oldest body and stops at its failure"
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
        XCTAssertEqual(StubProtocol.bodies.count, 2, "the second body is dropped unsent")
    }

    func testUnauthorizedForAnOldSecretKeepsANewRegistration() async {
        identity.register(uid: "u1", secret: "old")
        StubProtocol.outcomes = [.offline, .status(401), .status(204)]
        await reporter.report(token).value
        identity.register(uid: "u1", secret: "new")
        await reporter.report(shown).value
        XCTAssertEqual(identity.registration, Registration(uid: "u1", secret: "new"))
        XCTAssertEqual(reporter.queue, [])
        XCTAssertEqual(StubProtocol.bodies.map { $0["secret"] as? String }, ["old", "old", "new"])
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
}
