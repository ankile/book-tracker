import ActivityKit
import Foundation
@testable import BookTracker

/// An activity whose token and state changes the test drives.
@MainActor
final class FakeActivity: ReadingActivityHandle {
    let id: String
    let attributes: ReadingActivityAttributes
    var activityState: ActivityState = .active
    var content: ReadingContent
    var pushToken: Data?
    private(set) var updates: [ReadingContent] = []
    /// What `end` was called with; nil while it has not been.
    private(set) var ending: (content: ReadingContent?, policy: ActivityUIDismissalPolicy)?

    private let tokens = AsyncStream<Data>.makeStream()
    private let states = AsyncStream<ActivityState>.makeStream()

    init(id: String, attributes: ReadingActivityAttributes, content: ReadingContent, pushToken: Data? = nil) {
        self.id = id
        self.attributes = attributes
        self.content = content
        self.pushToken = pushToken
    }

    var pushTokenUpdates: any AsyncSequence<Data, Never> { tokens.stream }
    var activityStateUpdates: any AsyncSequence<ActivityState, Never> { states.stream }

    func update(_ content: ReadingContent) async {
        updates.append(content)
        self.content = content
    }

    /// Ends at once, as `.immediate` does.
    func end(_ content: ReadingContent?, dismissalPolicy: ActivityUIDismissalPolicy) async {
        ending = (content, dismissalPolicy)
        dismiss()
    }

    func receiveToken(_ token: Data) {
        pushToken = token
        tokens.continuation.yield(token)
    }

    /// Gone from the screen, e.g. swiped away by the reader.
    func dismiss() {
        activityState = .dismissed
        states.continuation.yield(.dismissed)
    }
}

@MainActor
final class FakeActivitySystem: ReadingActivitySystem {
    var pushToStartToken: Data?
    private(set) var all: [FakeActivity] = []
    private(set) var requested: [(activity: FakeActivity, pushType: PushType?)] = []
    private let startTokens = AsyncStream<Data>.makeStream()
    private let started = AsyncStream<any ReadingActivityHandle>.makeStream()

    var pushToStartTokenUpdates: any AsyncSequence<Data, Never> { startTokens.stream }
    var activities: [any ReadingActivityHandle] { all }
    var activityUpdates: any AsyncSequence<any ReadingActivityHandle, Never> { started.stream }

    func request(
        attributes: ReadingActivityAttributes, content: ReadingContent, pushType: PushType?
    ) throws -> any ReadingActivityHandle {
        let activity = FakeActivity(id: "requested-\(requested.count + 1)", attributes: attributes, content: content)
        all.append(activity)
        requested.append((activity, pushType))
        return activity
    }

    /// An activity already on screen when the app launches.
    @discardableResult
    func existing(
        _ timerId: String, token: Data? = nil, state: ReadingActivityAttributes.ContentState = .running
    ) -> FakeActivity {
        let activity = make(timerId, token: token, state: state)
        all.append(activity)
        return activity
    }

    /// An activity a start push puts on screen while the app runs.
    @discardableResult
    func pushStart(_ timerId: String) -> FakeActivity {
        let activity = make(timerId, token: nil, state: .running)
        all.append(activity)
        started.continuation.yield(activity)
        return activity
    }

    func receivePushToStartToken(_ token: Data) {
        startTokens.continuation.yield(token)
    }

    private func make(_ timerId: String, token: Data?, state: ReadingActivityAttributes.ContentState) -> FakeActivity {
        let attributes = readingTimer(timerId)
        return FakeActivity(
            id: "activity-\(all.count + 1)", attributes: attributes,
            content: ReadingContent(state: state, staleDate: attributes.staleDate), pushToken: token
        )
    }
}

func readingTimer(_ timerId: String) -> ReadingActivityAttributes {
    ReadingActivityAttributes(
        timerId: timerId, bookId: "b-\(timerId)", title: "Book \(timerId)",
        currentPage: 1, pageCount: 100, startedAtMs: 1_765_400_000_000
    )
}

/// Lets the controller's observing tasks, and the end and update calls it
/// makes from tasks, run on the main actor.
@MainActor
func settle() async {
    for _ in 0..<20 {
        await Task.yield()
    }
}
