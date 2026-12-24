import XCTest
@testable import BookTracker

@MainActor
final class LiveActivityControllerTests: XCTestCase {
    private var system: FakeActivitySystem!
    private var reports: [ReportChange] = []
    private var controller: LiveActivityController!

    override func setUp() async throws {
        system = FakeActivitySystem()
        reports = []
        controller = LiveActivityController(system: system, initialTokenGrace: .zero) { [unowned self] in reports.append($0) }
    }

    private func shown(_ timerId: String, _ token: String?) -> ReportChange {
        ReportChange(activities: [ReportedActivity(timerId: timerId, updateToken: token)])
    }

    func testReportsAnActivityWhenObservedAndAgainWhenItsTokenArrives() async {
        let first = system.existing("t1")
        system.existing("t2", token: Data([0x0b]))
        controller.startObserving()
        XCTAssertEqual(reports, [shown("t1", nil), shown("t2", "0b")])

        first.receiveToken(Data([0x0a]))
        await settle()
        XCTAssertEqual(reports.last, shown("t1", "0a"))
        // ActivityKit re-emits the current token on cold launch and duplicate
        // yields must not re-report.
        first.receiveToken(Data([0x0a]))
        await settle()
        XCTAssertEqual(reports.count, 3)

        system.pushStart("t3")
        await settle()
        XCTAssertEqual(reports.last, shown("t3", nil), "a push-started activity, before its token")
        XCTAssertEqual(reports.count, 4)
    }

    func testOfTwoActivitiesForOneTimerReportsTheOldestAndEndsTheNewer() async {
        let old = system.existing("t1", token: Data([0x01]))
        let new = system.existing("t1", token: Data([0x02]))
        controller.startObserving()
        await settle()
        XCTAssertEqual(reports, [shown("t1", "01")])
        XCTAssertNotNil(new.ending)
        XCTAssertNil(old.ending)

        // A start push that lost the race with the phone's own start.
        let pushed = system.pushStart("t1")
        await settle()
        XCTAssertNotNil(pushed.ending)
        XCTAssertNil(old.ending)
        XCTAssertEqual(reports, [shown("t1", "01")])
    }

    func testReportsEndedOnlyWhenTheLastActivityForATimerStopsShowing() async {
        let old = system.existing("t1")
        let new = system.existing("t1")
        controller.startObserving()
        await settle()
        XCTAssertNotNil(new.ending, "the duplicate ended")
        XCTAssertFalse(reports.contains(ReportChange(ended: ["t1"])), "t1 still shows")

        old.dismiss()
        await settle()
        XCTAssertEqual(reports.last, ReportChange(ended: ["t1"]))
    }

    func testOnceThePageNamesATimerOthersEndAndItStarts() async {
        let other = system.existing("t0")
        controller.startObserving()
        controller.setDesired(readingTimer("t1"))
        await settle()
        XCTAssertNotNil(other.ending)
        XCTAssertEqual(system.requested.count, 1)
        let started = system.requested[0]
        XCTAssertEqual(started.activity.attributes, readingTimer("t1"))
        XCTAssertEqual(started.activity.content.state, .running)
        XCTAssertEqual(started.activity.content.staleDate, readingTimer("t1").staleDate)
        XCTAssertEqual(started.pushType, .token)
        XCTAssertTrue(reports.contains(shown("t1", nil)))
        XCTAssertEqual(reports.last, ReportChange(ended: ["t0"]))

        controller.setDesired(readingTimer("t1"))
        XCTAssertEqual(system.requested.count, 1, "a matching activity is left alone")

        // In the background: a push-started timer stays, and only its
        // duplicate ends.
        controller.forgetDesired()
        let pushed = system.pushStart("t2")
        let duplicate = system.pushStart("t2")
        await settle()
        XCTAssertNil(pushed.ending)
        XCTAssertNil(started.activity.ending)
        XCTAssertNotNil(duplicate.ending)
        XCTAssertEqual(system.requested.count, 1)
    }

    func testEndingKeepsAStoppedStateAndStampsARunningOne() async throws {
        let stopped = system.existing("t1", state: .stopped(atMs: 1234))
        let running = system.existing("t2")
        controller.startObserving()
        let before = Date().epochMs
        controller.endAll()
        let after = Date().epochMs
        await settle()

        let stoppedEnd = try XCTUnwrap(stopped.ending)
        XCTAssertEqual(stoppedEnd.content?.state, .stopped(atMs: 1234))
        XCTAssertEqual(stoppedEnd.policy, .immediate)
        let runningEnd = try XCTUnwrap(running.ending)
        XCTAssertEqual(runningEnd.content?.state.phase, .stopped)
        let stoppedAtMs = try XCTUnwrap(runningEnd.content?.state.stoppedAtMs)
        XCTAssertTrue((before...after).contains(stoppedAtMs))
    }

    func testStopHandledRestartsAStoppedClockOnlyWhileThePageWantsThatTimer() async {
        let stopped = system.existing("t1", state: .stopped(atMs: 1234))
        let running = system.existing("t2")
        controller.startObserving()

        controller.stopHandled(timerId: "t1")
        await settle()
        XCTAssertEqual(stopped.updates.count, 0, "the page has not said what it wants")

        controller.setDesired(readingTimer("t1"))
        controller.stopHandled(timerId: "t1")
        await settle()
        XCTAssertEqual(stopped.updates.map(\.state), [.running])
        XCTAssertEqual(stopped.updates.first?.staleDate, readingTimer("t1").staleDate)
        XCTAssertNotNil(running.ending)
        XCTAssertEqual(running.updates.count, 0)
    }

    func testStopHandledLeavesARunningClockAlone() async {
        let running = system.existing("t1")
        controller.startObserving()
        controller.setDesired(readingTimer("t1"))
        controller.stopHandled(timerId: "t1")
        await settle()
        XCTAssertEqual(running.updates.count, 0)
    }

    func testReportsThePushToStartTokenWhenItChanges() async {
        system.pushToStartToken = Data([0xaa])
        controller.startObserving()
        system.receivePushToStartToken(Data([0xaa]))
        system.receivePushToStartToken(Data([0xbb]))
        system.receivePushToStartToken(Data([0xbb]))
        await settle()
        XCTAssertEqual(reports, [ReportChange(pushToStartToken: "bb")])
    }

    func testSnapshotListsTheKeptActivityPerTimerWithThePushToStartToken() async {
        system.pushToStartToken = Data([0xcc])
        system.existing("t1", token: Data([0x01]))
        system.existing("t1", token: Data([0x02]))
        system.existing("t2")
        controller.startObserving()
        XCTAssertEqual(controller.snapshot(), ReportChange(
            pushToStartToken: "cc",
            activities: [
                ReportedActivity(timerId: "t1", updateToken: "01"),
                ReportedActivity(timerId: "t2", updateToken: nil),
            ]
        ))
    }

    func testTokenArrivingWithinGraceWindowCoalescesInitialNilReport() async throws {
        var coalesced: [ReportChange] = []
        let graceController = LiveActivityController(system: system, initialTokenGrace: .milliseconds(80)) {
            coalesced.append($0)
        }
        let activity = system.existing("t1")
        graceController.startObserving()
        XCTAssertEqual(coalesced, [], "nil report is held briefly while waiting for the real push token")

        activity.receiveToken(Data([0x0a]))
        await settle()
        XCTAssertEqual(coalesced, [shown("t1", "0a")])

        try await Task.sleep(for: .milliseconds(120))
        XCTAssertEqual(coalesced, [shown("t1", "0a")], "expired grace timer does not send a trailing nil report")
    }

    func testFallbackNilReportFiresIfTokenDoesNotArriveInGraceWindow() async throws {
        var delayed: [ReportChange] = []
        let graceController = LiveActivityController(system: system, initialTokenGrace: .milliseconds(40)) {
            delayed.append($0)
        }
        let activity = system.existing("t1")
        graceController.startObserving()
        XCTAssertEqual(delayed, [])

        try await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(delayed, [shown("t1", nil)])

        activity.receiveToken(Data([0x0b]))
        await settle()
        XCTAssertEqual(delayed, [shown("t1", nil), shown("t1", "0b")])
    }

    func testEndingBeforeGraceWindowCancelsPendingNilReport() async throws {
        var delayed: [ReportChange] = []
        let graceController = LiveActivityController(system: system, initialTokenGrace: .milliseconds(80)) {
            delayed.append($0)
        }
        let activity = system.existing("t1")
        graceController.startObserving()
        activity.dismiss()
        await settle()

        try await Task.sleep(for: .milliseconds(120))
        XCTAssertEqual(delayed, [ReportChange(ended: ["t1"])])
    }

    func testSnapshotDuringGraceWindowCancelsDuplicatePendingNilReport() async throws {
        var delayed: [ReportChange] = []
        let graceController = LiveActivityController(system: system, initialTokenGrace: .milliseconds(60)) {
            delayed.append($0)
        }
        _ = system.existing("t1")
        graceController.startObserving()
        let snap = graceController.snapshot()
        XCTAssertEqual(snap, ReportChange(activities: [ReportedActivity(timerId: "t1", updateToken: nil)]))

        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(delayed, [], "snapshot already reported nil, so grace timer must not duplicate it")
    }

    func testRepeatedIdenticalDesiredRecoversAfterDismissal() async {
        controller.startObserving()
        controller.setDesired(readingTimer("t1"))
        await settle()
        XCTAssertEqual(system.requested.count, 1)

        system.requested[0].activity.dismiss()
        await settle()

        controller.setDesired(readingTimer("t1"))
        await settle()
        XCTAssertEqual(system.requested.count, 2, "identical desired message still reconciles against actual live state")
    }
}
