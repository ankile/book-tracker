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

    /// Whether items can be read: false from a restart of the phone until its
    /// first unlock. It asks for the item's data, as `read` does, because the
    /// attributes alone can be read while the data cannot.
    func isOpen(probing account: String) -> Bool {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecInteractionNotAllowed { return false }
        precondition(status == errSecSuccess || status == errSecItemNotFound,
                     "Keychain probe \(account) failed: \(status)")
        return true
    }

    func write(_ account: String, _ value: String) {
        let data = Data(value.utf8)
        let updateStatus = SecItemUpdate(
            query(account) as CFDictionary,
            [
                kSecValueData as String: data,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ] as CFDictionary
        )
        if updateStatus == errSecSuccess { return }
        precondition(updateStatus == errSecItemNotFound, "Keychain update \(account) failed: \(updateStatus)")
        var q = query(account)
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(q as CFDictionary, nil)
        precondition(addStatus == errSecSuccess, "Keychain write \(account) failed: \(addStatus)")
    }

    func delete(_ account: String) {
        let status = SecItemDelete(query(account) as CFDictionary)
        precondition(status == errSecSuccess || status == errSecItemNotFound,
                     "Keychain delete \(account) failed: \(status)")
    }
}

struct Registration: Codable, Equatable {
    let uid: String
    let secret: String
}

/// The device id, and the secret the signed-in page minted for this device.
/// Values are cached in memory after first read because only the main app
/// process touches this Keychain; every write keeps the cache and store in sync.
@MainActor
final class DeviceIdentity {
    private static let encoder = JSONEncoder()
    private static let decoder = JSONDecoder()

    private let store: SecretStore
    private var cachedDeviceId: String?
    private var cachedRegistration: Registration??
    private var cachedRetired: [Registration]?

    init(store: SecretStore) {
        self.store = store
    }

    /// A UUID generated once and kept in the Keychain.
    var deviceId: String {
        if let cachedDeviceId { return cachedDeviceId }
        if let id = store.read("deviceId") {
            cachedDeviceId = id
            return id
        }
        let id = UUID().uuidString.lowercased()
        store.write("deviceId", id)
        cachedDeviceId = id
        return id
    }

    var registration: Registration? {
        if let cachedRegistration { return cachedRegistration }
        let loaded: Registration?
        if let uid = store.read("registeredUid") {
            loaded = Registration(uid: uid, secret: store.read("secret")!)
        } else {
            loaded = nil
        }
        cachedRegistration = .some(loaded)
        return loaded
    }

    func register(uid: String, secret: String) {
        store.write("secret", secret)
        store.write("registeredUid", uid)
        cachedRegistration = .some(Registration(uid: uid, secret: secret))
    }

    func dropRegistration() {
        store.delete("registeredUid")
        store.delete("secret")
        cachedRegistration = .some(nil)
    }

    /// Sign-outs the backend has not been told about, oldest first, each with
    /// the secret it must be sent with. They stay in the Keychain, so one
    /// survives the app being terminated before it is delivered.
    private(set) var retired: [Registration] {
        get {
            if let cachedRetired { return cachedRetired }
            let loaded = store.read("retired").map {
                try! Self.decoder.decode([Registration].self, from: Data($0.utf8))
            } ?? []
            cachedRetired = loaded
            return loaded
        }
        set {
            cachedRetired = newValue
            if newValue.isEmpty {
                store.delete("retired")
            } else {
                store.write("retired", String(decoding: try! Self.encoder.encode(newValue), as: UTF8.self))
            }
        }
    }

    /// Signs the device out. The registration is kept as retired first, so an
    /// app terminated in between still tells the backend.
    func retireRegistration() {
        retired.append(registration!)
        dropRegistration()
    }

    func forgetRetired(_ registration: Registration) {
        retired.removeAll { $0 == registration }
    }
}
