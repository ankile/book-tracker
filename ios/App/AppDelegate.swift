import ActivityKit
import Network
import UIKit
import os

let log = Logger(subsystem: "com.ankile.booktracker", category: "shell")

/// `"development"` in Debug builds, `"production"` otherwise. It names the APNs
/// host the backend must use for this build's tokens.
enum BuildEnvironment {
    #if DEBUG
    static let name = "development"
    #else
    static let name = "production"
    #endif
}

enum AppOrigin {
    static let url = URL(string: "https://book.ankile.com/")!
    static let host = "book.ankile.com"
    static let reportEndpoint = URL(string: "https://europe-west1-book-tracker-d8f24.cloudfunctions.net/liveactivity-report")!

    /// Only `https://book.ankile.com` (default port) may use the bridge.
    static func isAppOrigin(protocol scheme: String, host: String, port: Int) -> Bool {
        scheme == "https" && host == Self.host && (port == 0 || port == 443)
    }
}

/// What the bridge and the Stop flow work with. A push that starts an
/// activity launches the app in the background with no UI, so these start at
/// launch, before any web view; see `StartGate` for the one case that waits.
@MainActor
final class AppServices {
    /// Nil until the services have started.
    private(set) static var shared: AppServices?
    private static let pathMonitor = NWPathMonitor()
    private static let pathQueue = DispatchQueue(label: "com.ankile.booktracker.network", qos: .utility)
    private static let keychain = Keychain(service: "com.ankile.booktracker")
    private static var preloadedKeychain: [String: String]?

    let identity: DeviceIdentity
    let reporter: Reporter
    let activities: LiveActivityController
    let inbox: StopInbox

    init(identity: DeviceIdentity, reporter: Reporter, activities: LiveActivityController, inbox: StopInbox) {
        self.identity = identity
        self.reporter = reporter
        self.activities = activities
        self.inbox = inbox
    }

    /// Whether the Keychain can be read yet; probes and loads every item under
    /// this service in one XPC round trip so `start()` does zero further reads.
    static func keychainIsOpen() -> Bool {
        guard let items = keychain.loadAllIfOpen() else { return false }
        preloadedKeychain = items
        return true
    }

    static func start() {
        precondition(shared == nil)
        let preloaded = preloadedKeychain
        preloadedKeychain = nil
        let identity = DeviceIdentity(store: keychain, preloaded: preloaded)
        let reportConfiguration = URLSessionConfiguration.ephemeral
        reportConfiguration.timeoutIntervalForRequest = 10
        reportConfiguration.timeoutIntervalForResource = 15
        let reporter = Reporter(
            endpoint: AppOrigin.reportEndpoint,
            session: URLSession(configuration: reportConfiguration),
            identity: identity,
            environment: BuildEnvironment.name,
            defaults: .standard,
            backgroundTask: UIApplicationBackgroundTask()
        )
        let activities = LiveActivityController(system: SystemReadingActivities()) { reporter.report($0) }
        shared = AppServices(identity: identity, reporter: reporter, activities: activities, inbox: .shared)
        activities.startObserving()
        pathMonitor.pathUpdateHandler = { path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in await reporter.flush() }
        }
        pathMonitor.start(queue: pathQueue)
        Task { await reporter.flush() }
    }
}

struct UIApplicationBackgroundTask: BackgroundTaskRunner {
    @MainActor
    func begin(_ name: String, onExpire: @escaping @MainActor () -> Void) -> () -> Void {
        var id = UIBackgroundTaskIdentifier.invalid
        id = UIApplication.shared.beginBackgroundTask(withName: name) {
            Task { @MainActor in onExpire() }
            if id != .invalid {
                UIApplication.shared.endBackgroundTask(id)
                id = .invalid
            }
        }
        return {
            guard id != .invalid else { return }
            UIApplication.shared.endBackgroundTask(id)
            id = .invalid
        }
    }
}

/// Unit tests run inside the app. There it starts nothing, so no test (or
/// mutant) can reach the real report endpoint or the app's own stored state.
let isUnitTestHost = ProcessInfo.processInfo.environment["BOOKTRACKER_UNIT_TESTS"] == "1"

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        if isUnitTestHost { return true }
        Self.gate = StartGate(keychainIsOpen: AppServices.keychainIsOpen, notifications: .default) {
            AppServices.start()
            #if DEBUG
            simulateStopTapIfAsked()
            #endif
        }
        return true
    }

    /// Set at launch, before any scene connects.
    private(set) static var gate: StartGate!
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        let window = UIWindow(windowScene: scene as! UIWindowScene)
        window.backgroundColor = .theme
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        self.window = window
        if isUnitTestHost { return }
        // The page talks to the services from its first message.
        AppDelegate.gate.whenStarted {
            window.rootViewController = WebViewController(mode: WebViewController.Mode.fromLaunchArguments())
        }
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        // Nothing has started in the unit test host, or before the first unlock.
        AppServices.shared?.activities.forgetDesired()
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        guard let services = AppServices.shared else { return }
        Task { @MainActor in await services.reporter.flush() }
    }
}

extension UIColor {
    /// The site's `theme-color`, `#35686a`.
    static let theme = UIColor(red: 0x35 / 255, green: 0x68 / 255, blue: 0x6a / 255, alpha: 1)
}

extension Data {
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}

#if DEBUG
/// `-SimulateStopAfter <seconds>`: performs the Stop intent in-process on the
/// first shown activity, as a lock screen tap would, for the simulator where
/// nothing can tap the lock screen.
private func simulateStopTapIfAsked() {
    let arguments = ProcessInfo.processInfo.arguments
    guard let index = arguments.firstIndex(of: "-SimulateStopAfter") else { return }
    let seconds = Double(arguments[index + 1])!
    Task { @MainActor in
        try await Task.sleep(for: .seconds(seconds))
        let activity = Activity<ReadingActivityAttributes>.activities.first!
        log.info("simulating a Stop tap for \(activity.attributes.timerId)")
        _ = try await StopReadingIntent(timerId: activity.attributes.timerId).perform()
    }
}
#endif
