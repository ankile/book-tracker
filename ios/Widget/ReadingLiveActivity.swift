import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

@main
struct BookTrackerWidgets: WidgetBundle {
    var body: some Widget {
        ReadingLiveActivity()
    }
}

private let theme = Color(red: 0x35 / 255, green: 0x68 / 255, blue: 0x6a / 255)
private let accent = Color(red: 0xa8 / 255, green: 0xd8 / 255, blue: 0xd5 / 255)

struct ReadingLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ReadingActivityAttributes.self) { context in
            LockScreenView(attributes: context.attributes, state: context.state)
                .activityBackgroundTint(theme)
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: "book.fill")
                        .font(.title2)
                        .foregroundStyle(accent)
                        .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    ElapsedText(attributes: context.attributes, state: context.state)
                        .font(.title2.monospacedDigit().weight(.semibold))
                        .frame(maxWidth: 110, alignment: .trailing)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.attributes.title)
                        .font(.headline)
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack {
                        PagesText(attributes: context.attributes)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        Spacer()
                        StopControl(attributes: context.attributes, state: context.state)
                    }
                    .padding(.horizontal, 4)
                }
            } compactLeading: {
                Image(systemName: "book.fill")
                    .foregroundStyle(accent)
            } compactTrailing: {
                ElapsedText(attributes: context.attributes, state: context.state)
                    .font(.caption.monospacedDigit())
                    .frame(maxWidth: 52, alignment: .trailing)
            } minimal: {
                Image(systemName: context.state.phase == .running ? "book.fill" : "stop.fill")
                    .foregroundStyle(accent)
            }
            .keylineTint(accent)
        }
    }
}

struct LockScreenView: View {
    let attributes: ReadingActivityAttributes
    let state: ReadingActivityAttributes.ContentState

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text(attributes.title)
                    .font(.headline)
                    .lineLimit(2)
                PagesText(attributes: attributes)
                    .font(.subheadline)
                    .foregroundStyle(.white.opacity(0.75))
                ElapsedText(attributes: attributes, state: state, alignment: .leading)
                    .font(.title.monospacedDigit().weight(.semibold))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            StopControl(attributes: attributes, state: state)
        }
        .foregroundStyle(.white)
        .padding(16)
    }
}

struct PagesText: View {
    let attributes: ReadingActivityAttributes

    var body: some View {
        Text("p. \(attributes.currentPage) / \(attributes.pageCount)")
    }
}

/// Counts up from `startedAtMs` by itself while running; frozen at the stopped
/// duration once Stop was tapped.
struct ElapsedText: View {
    let attributes: ReadingActivityAttributes
    let state: ReadingActivityAttributes.ContentState
    var alignment: TextAlignment = .trailing

    var body: some View {
        switch state.phase {
        case .running:
            Text(timerInterval: attributes.startedAt...Date.distantFuture, countsDown: false)
                .multilineTextAlignment(alignment)
        case .stopped:
            Text(formatElapsed(ms: state.stoppedAtMs! - attributes.startedAtMs))
        }
    }
}

struct StopControl: View {
    let attributes: ReadingActivityAttributes
    let state: ReadingActivityAttributes.ContentState

    var body: some View {
        switch state.phase {
        case .running:
            Button(intent: StopReadingIntent(timerId: attributes.timerId)) {
                Label("Stop", systemImage: "stop.fill")
                    .font(.subheadline.weight(.semibold))
            }
            .buttonStyle(.borderedProminent)
            .tint(accent)
            .foregroundStyle(theme)
        case .stopped:
            Label("Stopped", systemImage: "checkmark")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(accent)
        }
    }
}

/// `H:MM:SS`, or `M:SS` under an hour, matching the running timer's style.
func formatElapsed(ms: Int64) -> String {
    let total = max(0, ms) / 1000
    let hours = total / 3600
    let minutes = (total % 3600) / 60
    let seconds = total % 60
    if hours > 0 {
        return String(format: "%d:%02d:%02d", hours, minutes, seconds)
    }
    return String(format: "%d:%02d", minutes, seconds)
}
