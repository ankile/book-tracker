import ActivityKit
import Foundation

typealias ReadingContent = ActivityContent<ReadingActivityAttributes.ContentState>

/// One reading Live Activity: the part of `Activity` the controller uses.
@MainActor
protocol ReadingActivityHandle {
    var id: String { get }
    var attributes: ReadingActivityAttributes { get }
    var activityState: ActivityState { get }
    var content: ReadingContent { get }
    var pushToken: Data? { get }
    var pushTokenUpdates: any AsyncSequence<Data, Never> { get }
    var activityStateUpdates: any AsyncSequence<ActivityState, Never> { get }
    func update(_ content: ReadingContent) async
    func end(_ content: ReadingContent?, dismissalPolicy: ActivityUIDismissalPolicy) async
}

/// The static side of `Activity<ReadingActivityAttributes>`, so a fake can
/// stand in for ActivityKit in unit tests.
@MainActor
protocol ReadingActivitySystem {
    var pushToStartToken: Data? { get }
    var pushToStartTokenUpdates: any AsyncSequence<Data, Never> { get }
    var activities: [any ReadingActivityHandle] { get }
    var activityUpdates: any AsyncSequence<any ReadingActivityHandle, Never> { get }
    func request(
        attributes: ReadingActivityAttributes, content: ReadingContent, pushType: PushType?
    ) throws -> any ReadingActivityHandle
}

/// ActivityKit itself.
struct SystemReadingActivities: ReadingActivitySystem {
    typealias Kit = Activity<ReadingActivityAttributes>

    var pushToStartToken: Data? { Kit.pushToStartToken }
    var pushToStartTokenUpdates: any AsyncSequence<Data, Never> { Kit.pushToStartTokenUpdates }
    var activities: [any ReadingActivityHandle] { Kit.activities.map(SystemReadingActivity.init) }
    var activityUpdates: any AsyncSequence<any ReadingActivityHandle, Never> {
        Kit.activityUpdates.map { SystemReadingActivity(activity: $0) as any ReadingActivityHandle }
    }

    func request(
        attributes: ReadingActivityAttributes, content: ReadingContent, pushType: PushType?
    ) throws -> any ReadingActivityHandle {
        SystemReadingActivity(activity: try Kit.request(attributes: attributes, content: content, pushType: pushType))
    }
}

struct SystemReadingActivity: ReadingActivityHandle {
    let activity: Activity<ReadingActivityAttributes>

    var id: String { activity.id }
    var attributes: ReadingActivityAttributes { activity.attributes }
    var activityState: ActivityState { activity.activityState }
    var content: ReadingContent { activity.content }
    var pushToken: Data? { activity.pushToken }
    var pushTokenUpdates: any AsyncSequence<Data, Never> { activity.pushTokenUpdates }
    var activityStateUpdates: any AsyncSequence<ActivityState, Never> { activity.activityStateUpdates }

    func update(_ content: ReadingContent) async {
        await activity.update(content)
    }

    func end(_ content: ReadingContent?, dismissalPolicy: ActivityUIDismissalPolicy) async {
        await activity.end(content, dismissalPolicy: dismissalPolicy)
    }
}
