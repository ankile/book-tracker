/// A Live Activity the system currently shows.
struct ShownActivity: Equatable {
    let activityId: String
    let timerId: String
}

/// What the page last said should show. `unknown` until the first `timer`
/// message, e.g. after a background launch by a start push with no page.
enum DesiredTimer: Equatable {
    case unknown
    case known(ReadingActivityAttributes?)
}

enum ActivityAction: Equatable {
    case start(ReadingActivityAttributes)
    case end(activityId: String)
}

/// The Live Activity rule: at most one activity per `timerId` (the oldest
/// stays, newer duplicates end), and once the desired timer is known, only
/// that timer shows. `shown` is ordered oldest first.
func reconcile(shown: [ShownActivity], desired: DesiredTimer) -> [ActivityAction] {
    var actions: [ActivityAction] = []
    var kept = Set<String>()
    for activity in shown {
        if kept.contains(activity.timerId) {
            actions.append(.end(activityId: activity.activityId))
            continue
        }
        if case .known(let timer) = desired, activity.timerId != timer?.timerId {
            actions.append(.end(activityId: activity.activityId))
            continue
        }
        kept.insert(activity.timerId)
    }
    if case .known(let timer?) = desired, !kept.contains(timer.timerId) {
        actions.append(.start(timer))
    }
    return actions
}
