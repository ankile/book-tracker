import ActivityKit
import Foundation

/// Starts and ends the reading Live Activity, and reports its push tokens.
/// Created at app launch, so a background launch after a start push observes
/// and reports the new activity with no web page loaded.
@MainActor
final class LiveActivityController {
    typealias ReadingActivity = Activity<ReadingActivityAttributes>

    private let reporter: Reporter
    private var desired: DesiredTimer = .unknown
    /// Activity ids in the order this process first saw them; later is newer.
    private var order: [String] = []
    private var ending = Set<String>()
    private var pushToStartToken: String?

    init(reporter: Reporter) {
        self.reporter = reporter
    }

    func startObserving() {
        pushToStartToken = ReadingActivity.pushToStartToken?.hex
        for activity in ReadingActivity.activities {
            observe(activity)
        }
        Task {
            for await token in ReadingActivity.pushToStartTokenUpdates {
                let hex = token.hex
                guard hex != pushToStartToken else { continue }
                pushToStartToken = hex
                reporter.report(ReportChange(pushToStartToken: hex))
            }
        }
        Task {
            for await activity in ReadingActivity.activityUpdates {
                observe(activity)
                apply()
            }
        }
        apply()
    }

    /// The page's desired state, from a `timer` message.
    func setDesired(_ timer: ReadingActivityAttributes?) {
        desired = .known(timer)
        apply()
    }

    func endAll() {
        setDesired(nil)
    }

    /// The page is no longer running, so what it last said may be out of
    /// date by the time a push starts an activity. Until its next `timer`
    /// message only duplicates are removed.
    func forgetDesired() {
        desired = .unknown
    }

    /// The page finished a stop request. If it still wants that timer shown,
    /// the stop did not happen: set the frozen clock running again.
    func stopHandled(timerId: String) {
        guard case .known(let timer?) = desired, timer.timerId == timerId else { return }
        for activity in live()
        where activity.attributes.timerId == timerId && activity.content.state.phase == .stopped {
            Task {
                await activity.update(ActivityContent(state: .running, staleDate: activity.content.staleDate))
            }
        }
    }

    /// Everything the backend should know, sent after a new registration.
    func snapshot() -> ReportChange {
        ReportChange(
            pushToStartToken: pushToStartToken,
            activities: live().filter(isKept).map {
                ReportedActivity(timerId: $0.attributes.timerId, updateToken: $0.pushToken?.hex)
            }
        )
    }

    // MARK: -

    /// Observed activities on screen, oldest first. One the system has not yet
    /// handed to `activityUpdates` is left out until it is observed.
    private func live() -> [ReadingActivity] {
        ReadingActivity.activities
            .filter { order.contains($0.id) && $0.activityState.isShowing && !ending.contains($0.id) }
            .sorted { order.firstIndex(of: $0.id)! < order.firstIndex(of: $1.id)! }
    }

    /// The oldest live activity for its timer: the one whose token the
    /// backend should hold.
    private func isKept(_ activity: ReadingActivity) -> Bool {
        live().first { $0.attributes.timerId == activity.attributes.timerId }?.id == activity.id
    }

    private func apply() {
        let shown = live()
        let actions = reconcile(
            shown: shown.map { ShownActivity(activityId: $0.id, timerId: $0.attributes.timerId) },
            desired: desired
        )
        for action in actions {
            switch action {
            case .start(let attributes):
                start(attributes)
            case .end(let activityId):
                end(shown.first { $0.id == activityId }!)
            }
        }
    }

    private func start(_ attributes: ReadingActivityAttributes) {
        let activity: ReadingActivity
        do {
            activity = try ReadingActivity.request(
                attributes: attributes,
                content: ActivityContent(state: .running, staleDate: attributes.staleDate),
                pushType: .token
            )
        } catch {
            // Live Activities turned off in Settings, or the system's limit.
            log.error("could not start the Live Activity: \(error.localizedDescription)")
            return
        }
        observe(activity)
    }

    private func end(_ activity: ReadingActivity) {
        ending.insert(activity.id)
        let state = activity.content.state.phase == .stopped
            ? activity.content.state
            : .stopped(atMs: Date().epochMs)
        Task {
            await activity.end(ActivityContent(state: state, staleDate: nil), dismissalPolicy: .immediate)
        }
    }

    private func observe(_ activity: ReadingActivity) {
        guard !order.contains(activity.id) else { return }
        order.append(activity.id)
        let timerId = activity.attributes.timerId
        reportShown(activity, token: activity.pushToken)
        Task {
            for await token in activity.pushTokenUpdates {
                reportShown(activity, token: token)
            }
        }
        Task {
            for await state in activity.activityStateUpdates where !state.isShowing {
                ending.remove(activity.id)
                order.removeAll { $0 == activity.id }
                if !live().contains(where: { $0.attributes.timerId == timerId }) {
                    reporter.report(ReportChange(ended: [timerId]))
                }
                break
            }
        }
    }

    private func reportShown(_ activity: ReadingActivity, token: Data?) {
        guard isKept(activity) else { return }
        reporter.report(ReportChange(activities: [
            ReportedActivity(timerId: activity.attributes.timerId, updateToken: token?.hex),
        ]))
    }
}

private extension ActivityState {
    var isShowing: Bool {
        switch self {
        case .active, .stale: true
        case .ended, .dismissed: false
        default: true // .pending (iOS 26): requested, not yet on screen
        }
    }
}
