import Foundation
import Security

protocol SecretStore {
    func read(_ account: String) -> String?
    func write(_ account: String, _ value: String)
    func delete(_ account: String)
}

/// Generic-password items, readable after first unlock so a background launch
/// from a start push can still report with the secret.
struct Keychain: SecretStore {
    let service: String

    private func query(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    func read(_ account: String) -> String? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        precondition(status == errSecSuccess, "Keychain read \(account) failed: \(status)")
        return String(data: result as! Data, encoding: .utf8)!
    }

    func write(_ account: String, _ value: String) {
        delete(account)
        var q = query(account)
        q[kSecValueData as String] = Data(value.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(q as CFDictionary, nil)
        precondition(status == errSecSuccess, "Keychain write \(account) failed: \(status)")
    }

    func delete(_ account: String) {
        let status = SecItemDelete(query(account) as CFDictionary)
        precondition(status == errSecSuccess || status == errSecItemNotFound,
                     "Keychain delete \(account) failed: \(status)")
    }
}

struct Registration: Equatable {
    let uid: String
    let secret: String
}

/// The device id, and the secret the signed-in page minted for this device.
@MainActor
final class DeviceIdentity {
    private let store: SecretStore

    init(store: SecretStore) {
        self.store = store
    }

    /// A UUID generated once and kept in the Keychain.
    var deviceId: String {
        if let id = store.read("deviceId") { return id }
        let id = UUID().uuidString.lowercased()
        store.write("deviceId", id)
        return id
    }

    var registration: Registration? {
        guard let uid = store.read("registeredUid") else { return nil }
        return Registration(uid: uid, secret: store.read("secret")!)
    }

    func register(uid: String, secret: String) {
        store.write("secret", secret)
        store.write("registeredUid", uid)
    }

    func dropRegistration() {
        store.delete("registeredUid")
        store.delete("secret")
    }
}
