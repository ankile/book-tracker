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

/// Everything that must exist from launch, before any web view: a push that
/// starts an activity launches the app in the background with no UI.
@MainActor
final class AppServices {
    private(set) static var shared: AppServices!

    let identity: DeviceIdentity
    let reporter: Reporter
    let activities: LiveActivityController
    let inbox: StopInbox
    private let pathMonitor = NWPathMonitor()

    private init() {
        identity = DeviceIdentity(store: Keychain(service: "com.ankile.booktracker"))
        reporter = Reporter(
            endpoint: AppOrigin.reportEndpoint,
            session: .shared,
            identity: identity,
            environment: BuildEnvironment.name,
            defaults: .standard,
            backgroundTask: UIApplicationBackgroundTask()
        )
        activities = LiveActivityController(reporter: reporter)
        inbox = StopInbox.shared
    }

    static func launch() {
        precondition(shared == nil)
        let services = AppServices()
        shared = services
        services.activities.startObserving()
        services.pathMonitor.pathUpdateHandler = { path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in await services.reporter.flush() }
        }
        services.pathMonitor.start(queue: .main)
        Task { await services.reporter.flush() }
    }
}

struct UIApplicationBackgroundTask: BackgroundTaskRunner {
    @MainActor
    func begin(_ name: String) -> () -> Void {
        var id = UIBackgroundTaskIdentifier.invalid
        id = UIApplication.shared.beginBackgroundTask(withName: name) {
            UIApplication.shared.endBackgroundTask(id)
            id = .invalid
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
        AppServices.launch()
        #if DEBUG
        simulateStopTapIfAsked()
        #endif
        return true
    }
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
        window.rootViewController = isUnitTestHost
            ? UIViewController()
            : WebViewController(mode: WebViewController.Mode.fromLaunchArguments())
        window.makeKeyAndVisible()
        self.window = window
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        if isUnitTestHost { return }
        AppServices.shared.activities.forgetDesired()
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        if isUnitTestHost { return }
        Task { @MainActor in await AppServices.shared.reporter.flush() }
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
        let activity = LiveActivityController.ReadingActivity.activities.first!
        log.info("simulating a Stop tap for \(activity.attributes.timerId)")
        _ = try await StopReadingIntent(timerId: activity.attributes.timerId).perform()
    }
}
#endif
