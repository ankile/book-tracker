import XCTest
@testable import BookTracker

/// The start payload exactly as docs/ios-live-activity.md gives it, filled in.
final class ActivityPayloadTests: XCTestCase {
    private let startPayload = """
    {"aps": {
      "timestamp": 1765400000,
      "event": "start",
      "attributes-type": "ReadingActivityAttributes",
      "attributes": {"timerId": "t1", "bookId": "b1", "title": "Dune", "currentPage": 112, "pageCount": 412, "startedAtMs": 1765400000123},
      "content-state": {"phase": "running", "stoppedAtMs": null},
      "stale-date": 1765428800,
      "alert": {"title": "Dune", "body": "Reading timer started"},
      "input-push-token": 1
    }}
    """

    private func aps() throws -> [String: Any] {
        let object = try JSONSerialization.jsonObject(with: Data(startPayload.utf8)) as! [String: Any]
        return object["aps"] as! [String: Any]
    }

    private func reencode(_ value: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: value)
    }

    func testAttributesTypeIsTheSwiftTypeName() throws {
        XCTAssertEqual(try aps()["attributes-type"] as? String, String(describing: ReadingActivityAttributes.self))
    }

    func testDecodesStartAttributes() throws {
        let attributes = try JSONDecoder().decode(
            ReadingActivityAttributes.self, from: reencode(try aps()["attributes"]!)
        )
        XCTAssertEqual(attributes, ReadingActivityAttributes(
            timerId: "t1", bookId: "b1", title: "Dune",
            currentPage: 112, pageCount: 412, startedAtMs: 1_765_400_000_123
        ))
        XCTAssertEqual(attributes.startedAt.timeIntervalSince1970, 1_765_400_000.123, accuracy: 0.0005)
    }

    func testDecodesStartContentState() throws {
        let state = try JSONDecoder().decode(
            ReadingActivityAttributes.ContentState.self, from: reencode(try aps()["content-state"]!)
        )
        XCTAssertEqual(state, .running)
    }

    func testDecodesEndContentState() throws {
        let state = try JSONDecoder().decode(
            ReadingActivityAttributes.ContentState.self,
            from: Data(#"{"phase": "stopped", "stoppedAtMs": 1765403600000}"#.utf8)
        )
        XCTAssertEqual(state, .stopped(atMs: 1_765_403_600_000))
    }

    func testStaleDateIsEightHoursAfterStart() throws {
        let attributes = try JSONDecoder().decode(
            ReadingActivityAttributes.self, from: reencode(try aps()["attributes"]!)
        )
        XCTAssertEqual(attributes.staleDate.timeIntervalSince(attributes.startedAt), 8 * 3600)
    }
}
