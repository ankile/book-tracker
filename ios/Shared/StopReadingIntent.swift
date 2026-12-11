import ActivityKit
import AppIntents
import Foundation

/// The Stop button on the lock screen and in the Dynamic Island.
///
/// It is compiled into both targets so the widget can build the button, but
/// the system performs a `LiveActivityIntent` in the app's process, which is
/// where the page lives.
struct StopReadingIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Stop reading"
    static let isDiscoverable = false
    static let openAppWhenRun = true

    @available(iOS 26.0, *)
    static var supportedModes: IntentModes { .foreground(.immediate) }

    @Parameter(title: "Timer id")
    var timerId: String

    init() {}

    init(timerId: String) {
        self.timerId = timerId
    }

    func perform() async throws -> some IntentResult {
        let atMs = Date().epochMs
        for activity in Activity<ReadingActivityAttributes>.activities
        where activity.attributes.timerId == timerId {
            await activity.update(ActivityContent(
                state: .stopped(atMs: atMs),
                staleDate: activity.content.staleDate
            ))
        }
        await handOffStop(timerId: timerId, atMs: atMs)
        return .result()
    }
}
