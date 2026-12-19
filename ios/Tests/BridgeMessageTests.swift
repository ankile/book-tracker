import XCTest
@testable import BookTracker

final class BridgeMessageTests: XCTestCase {
    /// Bodies arrive as the Foundation objects WebKit builds from JS values,
    /// where every number is an NSNumber.
    func testDecodesEveryMessage() throws {
        XCTAssertEqual(try BridgeMessage.decode(["v": 1, "type": "hello"]), .hello)
        XCTAssertEqual(
            try BridgeMessage.decode(["v": 1, "type": "register", "uid": "u1", "secret": "s3cr3t"]),
            .register(uid: "u1", secret: "s3cr3t")
        )
        XCTAssertEqual(
            try BridgeMessage.decode(["v": 1, "type": "stopHandled", "timerId": "t1"]),
            .stopHandled(timerId: "t1")
        )
        XCTAssertEqual(try BridgeMessage.decode(["v": 1, "type": "signedOut"]), .signedOut)
    }

    func testDecodesATimer() throws {
        let body: [String: Any] = [
            "v": NSNumber(value: 1.0), "type": "timer", "uid": "u1",
            "timer": [
                "timerId": "t1", "bookId": "b1", "title": "Dune",
                "currentPage": NSNumber(value: 112.0), "pageCount": NSNumber(value: 412.0),
                "startedAtMs": NSNumber(value: 1_765_400_000_123.0),
            ] as [String: Any],
        ]
        XCTAssertEqual(
            try BridgeMessage.decode(body),
            .timer(uid: "u1", timer: ReadingActivityAttributes(
                timerId: "t1", bookId: "b1", title: "Dune",
                currentPage: 112, pageCount: 412, startedAtMs: 1_765_400_000_123
            ))
        )
    }

    func testDecodesANullTimer() throws {
        XCTAssertEqual(
            try BridgeMessage.decode(["v": 1, "type": "timer", "uid": "u1", "timer": NSNull()]),
            .timer(uid: "u1", timer: nil)
        )
    }

    func testRefusesWhatTheContractDoesNotDescribe() {
        XCTAssertThrowsError(try BridgeMessage.decode("hello"))
        XCTAssertThrowsError(try BridgeMessage.decode(["type": "hello"]), "missing v")
        XCTAssertThrowsError(try BridgeMessage.decode(["v": 2, "type": "hello"]), "wrong version")
        XCTAssertThrowsError(try BridgeMessage.decode(["v": 1, "type": "launchMissiles"]))
        XCTAssertThrowsError(try BridgeMessage.decode(["v": 1, "type": "register", "uid": "u1"]), "missing secret")
        XCTAssertThrowsError(try BridgeMessage.decode([
            "v": 1, "type": "timer", "uid": "u1",
            "timer": ["timerId": "t1", "bookId": "b1", "title": "Dune",
                      "currentPage": 1.5, "pageCount": 2, "startedAtMs": 3] as [String: Any],
        ]), "fractional page")
        XCTAssertThrowsError(try BridgeMessage.decode(["v": true, "type": "hello"]), "boolean version")
        XCTAssertThrowsError(try BridgeMessage.decode([
            "v": 1, "type": "timer", "uid": "u1",
            "timer": ["timerId": "t1", "bookId": "b1", "title": "Dune",
                      "currentPage": true, "pageCount": 2, "startedAtMs": 3] as [String: Any],
        ]), "boolean page")
        XCTAssertThrowsError(try BridgeMessage.decode([
            "v": 1, "type": "timer", "uid": "u1",
            "timer": "not-an-object",
        ]), "non-object timer")
        XCTAssertThrowsError(try BridgeMessage.decode([
            "v": 1, "type": "timer", "uid": "u1",
            "timer": ["timerId": "t1", "bookId": "b1", "title": "Dune",
                      "currentPage": 1, "pageCount": 2, "startedAtMs": NSNumber(value: UInt64.max)] as [String: Any],
        ]), "uint64 overflow")
    }

    func testOnlyTheAppOriginMayUseTheBridge() {
        XCTAssertTrue(AppOrigin.isAppOrigin(protocol: "https", host: "book.ankile.com", port: 0))
        XCTAssertTrue(AppOrigin.isAppOrigin(protocol: "https", host: "book.ankile.com", port: 443))
        XCTAssertFalse(AppOrigin.isAppOrigin(protocol: "http", host: "book.ankile.com", port: 0))
        XCTAssertFalse(AppOrigin.isAppOrigin(protocol: "https", host: "evil.ankile.com", port: 0))
        XCTAssertFalse(AppOrigin.isAppOrigin(protocol: "https", host: "book.ankile.com.evil.com", port: 0))
        XCTAssertFalse(AppOrigin.isAppOrigin(protocol: "https", host: "book.ankile.com", port: 8443))
        XCTAssertFalse(AppOrigin.isAppOrigin(protocol: "file", host: "", port: 0))
    }
}
