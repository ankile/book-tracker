import ActivityKit
import Foundation

/// Starts and ends the reading Live Activity, and reports its push tokens.
/// Created at app launch, so a background launch after a start push observes
/// and reports the new activity with no web page loaded.
@MainActor
final class LiveActivityController {
    typealias ReadingActivity = any ReadingActivityHandle

    private let system: any ReadingActivitySystem
    private let report: (ReportChange) -> Void
    private var desired: DesiredTimer = .unknown
    /// Activity ids in the order this process first saw them; later is newer.
    private var order: [String] = []
    private var ending = Set<String>()
    private var pushToStartToken: String?
    /// Last reported updateToken per observed activity id (`nil` hex stored as `.some(nil)`).
    private var lastReportedToken: [String: String?] = [:]
    private var tokenTasks: [String: Task<Void, Never>] = [:]

    /// `report` receives every change the backend should hear about.
    init(system: any ReadingActivitySystem, report: @escaping (ReportChange) -> Void) {
        self.system = system
        self.report = report
    }

    func startObserving() {
        pushToStartToken = system.pushToStartToken?.hex
        for activity in system.activities {
            observe(activity)
        }
        Task {
            for await token in system.pushToStartTokenUpdates {
                let hex = token.hex
                guard hex != pushToStartToken else { continue }
                pushToStartToken = hex
                report(ReportChange(pushToStartToken: hex))
            }
        }
        Task {
            for await activity in system.activityUpdates {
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
    /// `live()` holds one activity per timer here: `apply` has already begun
    /// ending any duplicate.
    func snapshot() -> ReportChange {
        ReportChange(
            pushToStartToken: pushToStartToken,
            activities: live().map {
                ReportedActivity(timerId: $0.attributes.timerId, updateToken: $0.pushToken?.hex)
            }
        )
    }

    // MARK: -

    /// Observed activities on screen, oldest first. One the system has not yet
    /// handed to `activityUpdates` is left out until it is observed.
    private func live() -> [ReadingActivity] {
        system.activities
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
            activity = try system.request(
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
        guard activity.activityState.isShowing, !order.contains(activity.id) else { return }
        order.append(activity.id)
        let timerId = activity.attributes.timerId
        reportShown(activity, token: activity.pushToken)
        tokenTasks[activity.id] = Task {
            for await token in activity.pushTokenUpdates {
                reportShown(activity, token: token)
            }
        }
        Task {
            for await state in activity.activityStateUpdates where !state.isShowing {
                tokenTasks.removeValue(forKey: activity.id)?.cancel()
                lastReportedToken.removeValue(forKey: activity.id)
                ending.remove(activity.id)
                order.removeAll { $0 == activity.id }
                if !live().contains(where: { $0.attributes.timerId == timerId }) {
                    report(ReportChange(ended: [timerId]))
                }
                break
            }
        }
    }

    private func reportShown(_ activity: ReadingActivity, token: Data?) {
        guard isKept(activity) else { return }
        let hex = token?.hex
        if let previous = lastReportedToken[activity.id], previous == hex {
            log.info("skipped duplicate push token update")
            return
        }
        lastReportedToken[activity.id] = hex
        report(ReportChange(activities: [
            ReportedActivity(timerId: activity.attributes.timerId, updateToken: hex),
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
