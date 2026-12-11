import XCTest
@testable import BookTracker

/// Decodes the pushes the backend sends, from the fixture its own tests pin
/// (shared/live-activity-fixtures.json, bundled into this test target).
final class ActivityPayloadTests: XCTestCase {
    private func fixture() throws -> [String: Any] {
        let url = Bundle(for: Self.self).url(forResource: "live-activity-fixtures", withExtension: "json")!
        return try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    }

    private func aps(_ push: String = "start") throws -> [String: Any] {
        let payload = (try fixture()[push] as! [String: Any])["payload"] as! [String: Any]
        return payload["aps"] as! [String: Any]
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
            timerId: "11111111-1111-4111-8111-111111111111", bookId: "book-1", title: "Middlemarch",
            currentPage: 120, pageCount: 880, startedAtMs: 1_796_893_200_500
        ))
        XCTAssertEqual(attributes.startedAt.timeIntervalSince1970, 1_796_893_200.5, accuracy: 0.0005)
    }

    func testDecodesStartContentState() throws {
        let state = try JSONDecoder().decode(
            ReadingActivityAttributes.ContentState.self, from: reencode(try aps()["content-state"]!)
        )
        XCTAssertEqual(state, .running)
    }

    func testDecodesEndContentState() throws {
        let state = try JSONDecoder().decode(
            ReadingActivityAttributes.ContentState.self, from: reencode(try aps("end")["content-state"]!)
        )
        XCTAssertEqual(state, .stopped(atMs: 1_796_895_000_250))
    }

    func testStaleDateIsEightHoursAfterStart() throws {
        let attributes = try JSONDecoder().decode(
            ReadingActivityAttributes.self, from: reencode(try aps()["attributes"]!)
        )
        XCTAssertEqual(attributes.staleDate.timeIntervalSince(attributes.startedAt), 8 * 3600)
    }
}
