import ActivityKit
import Foundation

/// The Live Activity's data. Property names are the JSON keys of the APNs
/// start payload's `attributes` and `content-state` (docs/ios-live-activity.md),
/// and also the bridge's `timer` object. Times are integer epoch milliseconds,
/// never `Date`.
struct ReadingActivityAttributes: ActivityAttributes, Equatable {
    struct ContentState: Codable, Hashable {
        enum Phase: String, Codable, Hashable {
            case running
            case stopped
        }

        var phase: Phase
        /// When the reader tapped Stop; set only in `phase: .stopped`.
        var stoppedAtMs: Int64?

        static let running = ContentState(phase: .running, stoppedAtMs: nil)

        static func stopped(atMs: Int64) -> ContentState {
            ContentState(phase: .stopped, stoppedAtMs: atMs)
        }
    }

    var timerId: String
    var bookId: String
    var title: String
    var currentPage: Int
    var pageCount: Int
    var startedAtMs: Int64

    /// An activity counts as stale eight hours after its timer started.
    static let staleAfter: TimeInterval = 8 * 60 * 60

    var startedAt: Date { Date(epochMs: startedAtMs) }
    var staleDate: Date { startedAt.addingTimeInterval(Self.staleAfter) }
}

extension Date {
    init(epochMs: Int64) {
        self.init(timeIntervalSince1970: Double(epochMs) / 1000)
    }

    var epochMs: Int64 { Int64((timeIntervalSince1970 * 1000).rounded()) }
}
