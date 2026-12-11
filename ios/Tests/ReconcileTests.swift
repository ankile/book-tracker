import XCTest
@testable import BookTracker

final class ReconcileTests: XCTestCase {
    private func timer(_ id: String) -> ReadingActivityAttributes {
        ReadingActivityAttributes(timerId: id, bookId: "b", title: "T", currentPage: 1, pageCount: 2, startedAtMs: 1)
    }

    private func shown(_ activityId: String, _ timerId: String) -> ShownActivity {
        ShownActivity(activityId: activityId, timerId: timerId)
    }

    func testStartsTheDesiredTimerWhenNothingShows() {
        XCTAssertEqual(reconcile(shown: [], desired: .known(timer("t1"))), [.start(timer("t1"))])
    }

    func testLeavesAMatchingActivityAlone() {
        XCTAssertEqual(reconcile(shown: [shown("a1", "t1")], desired: .known(timer("t1"))), [])
    }

    func testEndsOtherTimersAndStartsTheDesiredOne() {
        XCTAssertEqual(
            reconcile(shown: [shown("a1", "t0")], desired: .known(timer("t1"))),
            [.end(activityId: "a1"), .start(timer("t1"))]
        )
    }

    func testNoTimerEndsEverything() {
        XCTAssertEqual(
            reconcile(shown: [shown("a1", "t1"), shown("a2", "t2")], desired: .known(nil)),
            [.end(activityId: "a1"), .end(activityId: "a2")]
        )
    }

    func testEndsTheNewerDuplicateForTheDesiredTimer() {
        XCTAssertEqual(
            reconcile(shown: [shown("old", "t1"), shown("new", "t1")], desired: .known(timer("t1"))),
            [.end(activityId: "new")]
        )
    }

    func testUnknownDesiredOnlyRemovesDuplicates() {
        // A background launch after a start push: no page, so nothing is
        // started or ended except the newer duplicate.
        XCTAssertEqual(
            reconcile(shown: [shown("a1", "t1"), shown("b1", "t2"), shown("a2", "t1")], desired: .unknown),
            [.end(activityId: "a2")]
        )
    }

    func testUnknownDesiredWithNothingShownDoesNothing() {
        XCTAssertEqual(reconcile(shown: [], desired: .unknown), [])
    }
}
