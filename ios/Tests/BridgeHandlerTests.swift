import XCTest
@testable import BookTracker

/// Fails every request as offline, so reports stay where a test can see them.
final class OfflineProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client!.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
    }
    override func stopLoading() {}
}

@MainActor
final class BridgeHandlerTests: XCTestCase {
    private var identity: DeviceIdentity!
    private var reporter: Reporter!
    private var system: FakeActivitySystem!
    private var activities: LiveActivityController!
    private var inbox: StopInbox!
    private var inBackground = false
    private var hellos = 0
    private var handler: BridgeHandler!

    override func setUp() async throws {
        identity = DeviceIdentity(store: MemoryStore())
        let defaults = UserDefaults(suiteName: "BridgeHandlerTests-\(UUID())")!
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OfflineProtocol.self]
        reporter = Reporter(
            endpoint: URL(string: "https://report.invalid/liveactivity-report")!,
            session: URLSession(configuration: configuration),
            identity: identity,
            environment: "development",
            defaults: defaults,
            backgroundTask: NoBackgroundTask()
        )
        system = FakeActivitySystem()
        activities = LiveActivityController(system: system) { [unowned self] in reporter.report($0) }
        inbox = StopInbox(defaults: defaults)
        inBackground = false
        hellos = 0
        handler = BridgeHandler(
            services: AppServices(identity: identity, reporter: reporter, activities: activities, inbox: inbox),
            appIsInBackground: { [unowned self] in inBackground }
        ) { [unowned self] in hellos += 1 }
    }

    func testHelloReturnsTheDeviceTheRegistrationTheEnvironmentAndThePendingStop() {
        var reply = handler.handle(.hello)
        XCTAssertEqual(hellos, 1)
        XCTAssertEqual(reply["deviceId"] as? String, identity.deviceId)
        XCTAssertTrue(reply["registeredUid"] is NSNull)
        XCTAssertEqual(reply["environment"] as? String, BuildEnvironment.name)
        XCTAssertTrue(reply["pendingStop"] is NSNull)

        identity.register(uid: "u1", secret: "s1")
        inbox.receive(StopRequest(timerId: "t1", atMs: 42))
        reply = handler.handle(.hello)
        XCTAssertEqual(reply["registeredUid"] as? String, "u1")
        let stop = reply["pendingStop"] as? [String: Any]
        XCTAssertEqual(stop?["timerId"] as? String, "t1")
        XCTAssertEqual(stop?["atMs"] as? Int64, 42)
    }

    func testRegisterStoresTheRegistrationAndReportsTheSnapshot() {
        system.existing("t1", token: Data([0x01]))
        activities.startObserving()
        XCTAssertTrue(handler.handle(.register(uid: "u1", secret: "s1")).isEmpty)
        XCTAssertEqual(identity.registration, Registration(uid: "u1", secret: "s1"))
        XCTAssertEqual(reporter.queue, [QueuedReport(
            uid: "u1", change: ReportChange(activities: [ReportedActivity(timerId: "t1", updateToken: "01")])
        )])
    }

    func testRegisterWithNothingToReportReportsNothing() {
        activities.startObserving()
        _ = handler.handle(.register(uid: "u1", secret: "s1"))
        XCTAssertEqual(identity.registration, Registration(uid: "u1", secret: "s1"))
        XCTAssertEqual(reporter.queue, [])
    }

    func testTimerSetsTheDesiredTimerOnlyOutsideTheBackground() {
        identity.register(uid: "u1", secret: "s1")
        activities.startObserving()
        inBackground = true
        var reply = handler.handle(.timer(uid: "u1", timer: readingTimer("t1")))
        XCTAssertEqual(reply["registeredUid"] as? String, "u1")
        XCTAssertTrue(system.requested.isEmpty)

        inBackground = false
        reply = handler.handle(.timer(uid: "u1", timer: readingTimer("t1")))
        XCTAssertEqual(reply["registeredUid"] as? String, "u1")
        XCTAssertEqual(system.requested.map(\.activity.attributes), [readingTimer("t1")])
    }

    func testTimerRepliesWithNoRegistration() {
        let reply = handler.handle(.timer(uid: "u1", timer: nil))
        XCTAssertTrue(reply["registeredUid"] is NSNull)
    }

    func testStopHandledClearsTheMatchingStopAndTellsTheController() async {
        let stopped = system.existing("t1", state: .stopped(atMs: 1234))
        activities.startObserving()
        inbox.receive(StopRequest(timerId: "t1", atMs: 1234))
        _ = handler.handle(.timer(uid: "u1", timer: readingTimer("t1")))

        _ = handler.handle(.stopHandled(timerId: "t2"))
        XCTAssertEqual(inbox.pending, StopRequest(timerId: "t1", atMs: 1234), "another timer's stop stays")

        XCTAssertTrue(handler.handle(.stopHandled(timerId: "t1")).isEmpty)
        XCTAssertNil(inbox.pending)
        await settle()
        XCTAssertEqual(stopped.updates.map(\.state), [.running], "the page still shows t1")
    }

    func testSignedOutUnregistersEndsEverythingAndClearsTheInbox() async {
        identity.register(uid: "u1", secret: "s1")
        let shown = system.existing("t1")
        activities.startObserving()
        inbox.receive(StopRequest(timerId: "t1", atMs: 1234))

        XCTAssertTrue(handler.handle(.signedOut).isEmpty)
        XCTAssertNil(identity.registration)
        XCTAssertEqual(identity.retired, [Registration(uid: "u1", secret: "s1")])
        XCTAssertNil(inbox.pending)
        await settle()
        XCTAssertNotNil(shown.ending)
    }
}
