import Foundation

/// A Stop tap on the lock screen, waiting for the page to run the stop flow.
struct StopRequest: Codable, Equatable {
    let timerId: String
    let atMs: Int64

    var jsonObject: [String: Any] { ["timerId": timerId, "atMs": atMs] }
}

/// Holds the stop request until the page sends `stopHandled`. Persisted, so a
/// request survives the app being killed before the page loads.
@MainActor
final class StopInbox {
    static let shared = StopInbox(defaults: .standard)

    private static let encoder = JSONEncoder()
    private static let decoder = JSONDecoder()

    private let defaults: UserDefaults
    private let key = "pendingStop"
    private var storedPending: StopRequest?

    /// Set by the web shell: delivers the request to a page that is already loaded.
    var onStop: ((StopRequest) -> Void)?

    init(defaults: UserDefaults) {
        self.defaults = defaults
        self.storedPending = defaults.data(forKey: key).map {
            try! Self.decoder.decode(StopRequest.self, from: $0)
        }
    }

    private(set) var pending: StopRequest? {
        get { storedPending }
        set {
            guard newValue != storedPending else { return }
            storedPending = newValue
            if let newValue {
                defaults.set(try! Self.encoder.encode(newValue), forKey: key)
            } else {
                defaults.removeObject(forKey: key)
            }
        }
    }

    func receive(_ request: StopRequest) {
        pending = request
        onStop?(request)
    }

    func handled(timerId: String) {
        if pending?.timerId == timerId {
            pending = nil
        }
    }

    func clear() {
        pending = nil
    }
}

/// The Stop intent's hand-off to the page; see `StopReadingIntent`.
func handOffStop(timerId: String, atMs: Int64) async {
    await StopInbox.shared.receive(StopRequest(timerId: timerId, atMs: atMs))
}
