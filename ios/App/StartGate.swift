import UIKit

/// Starts the app's services once the Keychain can be read. A start push can
/// launch the app in the background on a phone that has restarted and not yet
/// been unlocked; until that first unlock the Keychain (and `UserDefaults`)
/// cannot be read, so nothing starts before it.
@MainActor
final class StartGate {
    private let keychainIsOpen: () -> Bool
    private let start: () -> Void
    private var started = false
    private var afterStart: [() -> Void] = []

    init(keychainIsOpen: @escaping () -> Bool, notifications: NotificationCenter, start: @escaping () -> Void) {
        self.keychainIsOpen = keychainIsOpen
        self.start = start
        if keychainIsOpen() {
            begin()
            return
        }
        log.info("Keychain closed until the first unlock; starting then")
        // The observer stays for the app's lifetime; `begin` runs once.
        notifications.addObserver(
            forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: nil
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.begin() }
        }
    }

    /// Runs `body` once the services have started, at once if they have. A
    /// gate still waiting probes the Keychain again first: a scene connecting
    /// usually means the phone was unlocked, and an app suspended at that
    /// moment may not have been told.
    func whenStarted(_ body: @escaping () -> Void) {
        if !started && keychainIsOpen() {
            begin()
        }
        if started {
            body()
        } else {
            afterStart.append(body)
        }
    }

    private func begin() {
        guard !started else { return }
        started = true
        start()
        for body in afterStart {
            body()
        }
        afterStart = []
    }
}
