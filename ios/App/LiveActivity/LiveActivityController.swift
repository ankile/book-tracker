import ActivityKit
import Foundation

/// Starts and ends the reading Live Activity, and reports its push tokens.
/// Created at app launch, so a background launch after a start push observes
/// and reports the new activity with no web page loaded.
@MainActor
final class LiveActivityController {
    typealias ReadingActivity = any ReadingActivityHandle

    private let system: any ReadingActivitySystem
    private let initialTokenGrace: Duration
    private let report: (ReportChange) -> Void
    private var desired: DesiredTimer = .unknown
    /// Activity ids in the order this process first saw them; later is newer.
    private var order: [String] = []
    private var ending = Set<String>()
    private var pushToStartToken: String?
    /// Last reported updateToken per observed activity id (`nil` hex stored as `.some(nil)`).
    private var lastReportedToken: [String: String?] = [:]
    private var tokenTasks: [String: Task<Void, Never>] = [:]
    /// Delayed `updateToken: nil` reports waiting briefly for ActivityKit's
    /// initial `pushTokenUpdates` yield so normal starts send one report instead of two.
    private var pendingNilReports: [String: Task<Void, Never>] = [:]

    /// `report` receives every change the backend should hear about.
    init(
        system: any ReadingActivitySystem,
        initialTokenGrace: Duration = .milliseconds(450),
        report: @escaping (ReportChange) -> Void
    ) {
        self.system = system
        self.initialTokenGrace = initialTokenGrace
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
        let next = DesiredTimer.known(timer)
        if next == desired && next == .known(nil) && order.isEmpty { return }
        desired = next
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
    /// ending any duplicate. Any pending initial-nil grace report for a kept
    /// activity is cancelled and recorded as reported so registration does not
    /// trigger a duplicate nil report when the grace window expires.
    func snapshot() -> ReportChange {
        let kept = live()
        var reported: [ReportedActivity] = []
        reported.reserveCapacity(kept.count)
        for activity in kept {
            let hex = activity.pushToken?.hex
            pendingNilReports.removeValue(forKey: activity.id)?.cancel()
            lastReportedToken[activity.id] = hex
            reported.append(ReportedActivity(timerId: activity.attributes.timerId, updateToken: hex))
        }
        return ReportChange(
            pushToStartToken: pushToStartToken,
            activities: reported
        )
    }

    // MARK: -

    /// Observed activities on screen, oldest first. One the system has not yet
    /// handed to `activityUpdates` is left out until it is observed.
    private func live() -> [ReadingActivity] {
        let rank = Dictionary(uniqueKeysWithValues: order.enumerated().map { ($1, $0) })
        return system.activities
            .filter { rank[$0.id] != nil && $0.activityState.isShowing && !ending.contains($0.id) }
            .sorted { rank[$0.id]! < rank[$1.id]! }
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
        pendingNilReports.removeValue(forKey: activity.id)?.cancel()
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
        let activityId = activity.id
        if let token = activity.pushToken {
            reportShown(activity, token: token)
        } else if initialTokenGrace == .zero {
            reportShown(activity, token: nil)
        } else {
            // ActivityKit typically delivers the real push token within a few
            // hundred milliseconds. Deferring the fallback `nil` report avoids
            // a duplicate POST while staying well inside the server's 6 s
            // start-push delay.
            let grace = initialTokenGrace
            pendingNilReports[activityId] = Task { [weak self] in
                try? await Task.sleep(for: grace)
                guard let self, !Task.isCancelled else { return }
                self.pendingNilReports.removeValue(forKey: activityId)
                guard self.lastReportedToken[activityId] == nil,
                      self.order.contains(activityId),
                      !self.ending.contains(activityId) else { return }
                self.reportShown(activity, token: nil)
            }
        }
        tokenTasks[activityId] = Task { [weak self] in
            for await token in activity.pushTokenUpdates {
                guard let self else { return }
                self.pendingNilReports.removeValue(forKey: activityId)?.cancel()
                self.reportShown(activity, token: token)
            }
        }
        Task { [weak self] in
            for await state in activity.activityStateUpdates where !state.isShowing {
                guard let self else { return }
                self.pendingNilReports.removeValue(forKey: activityId)?.cancel()
                self.tokenTasks.removeValue(forKey: activityId)?.cancel()
                self.lastReportedToken.removeValue(forKey: activityId)
                self.ending.remove(activityId)
                self.order.removeAll { $0 == activityId }
                if !self.live().contains(where: { $0.attributes.timerId == timerId }) {
                    self.report(ReportChange(ended: [timerId]))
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
