import UIKit
import XCTest
@testable import BookTracker

@MainActor
final class StartGateTests: XCTestCase {
    private var notifications: NotificationCenter!
    private var keychainIsOpen = false
    private var events: [String] = []

    override func setUp() async throws {
        notifications = NotificationCenter()
        keychainIsOpen = false
        events = []
    }

    private func makeGate() -> StartGate {
        StartGate(keychainIsOpen: { [unowned self] in keychainIsOpen }, notifications: notifications) {
            [unowned self] in events.append("start")
        }
    }

    private func unlock() {
        notifications.post(name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
    }

    func testStartsAtOnceWhenTheKeychainIsOpen() {
        keychainIsOpen = true
        let gate = makeGate()
        XCTAssertEqual(events, ["start"])
        gate.whenStarted { self.events.append("scene") }
        XCTAssertEqual(events, ["start", "scene"])
        unlock()
        XCTAssertEqual(events, ["start", "scene"])
    }

    func testClosedKeychainStartsNothingUntilTheFirstUnlockThenStartsOnce() {
        let gate = makeGate()
        XCTAssertEqual(events, [])
        unlock()
        XCTAssertEqual(events, ["start"])
        unlock()
        XCTAssertEqual(events, ["start"], "a later unlock does not start again")
        withExtendedLifetime(gate) {}
    }

    func testASceneWaitsForTheUnlockWhileTheKeychainIsClosed() {
        let gate = makeGate()
        gate.whenStarted { self.events.append("scene") }
        XCTAssertEqual(events, [])
        unlock()
        XCTAssertEqual(events, ["start", "scene"])
    }

    func testASceneStartsTheServicesWhenTheKeychainOpenedBeforeTheUnlockArrived() {
        let gate = makeGate()
        keychainIsOpen = true
        gate.whenStarted { self.events.append("scene") }
        XCTAssertEqual(events, ["start", "scene"])
        unlock()
        XCTAssertEqual(events, ["start", "scene"])
    }
}
