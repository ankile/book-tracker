import Foundation

/// A message from the page to the `bookTracker` handler (docs/ios-live-activity.md).
enum BridgeMessage: Equatable {
    case hello
    case register(uid: String, secret: String)
    case timer(uid: String, timer: ReadingActivityAttributes?)
    case stopHandled(timerId: String)
    case signedOut
}

struct BridgeDecodingError: Error, CustomStringConvertible {
    let description: String
}

extension BridgeMessage {
    private static let minInt64Number = NSNumber(value: Int64.min)
    private static let maxInt64Number = NSNumber(value: Int64.max)

    private static func exactInt64(_ value: Any?) -> Int64? {
        guard let number = value as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        if !CFNumberIsFloatType(number) {
            guard number.compare(minInt64Number) != .orderedAscending,
                  number.compare(maxInt64Number) != .orderedDescending else { return nil }
            return number.int64Value
        }
        let d = number.doubleValue
        guard d.isFinite, d.rounded(.towardZero) == d,
              d >= -9_007_199_254_740_992, d <= 9_007_199_254_740_992 else { return nil }
        return Int64(d)
    }

    private static func exactInt(_ value: Any?) -> Int? {
        guard let value = exactInt64(value) else { return nil }
        return Int(exactly: value)
    }

    private static func requiredString(_ dict: [String: Any], key: String, context: String) throws -> String {
        guard let value = dict[key] as? String else {
            throw BridgeDecodingError(description: "malformed \(context) message: missing or invalid \(key)")
        }
        return value
    }

    private static func decodeTimerAttributes(_ value: Any?) throws -> ReadingActivityAttributes? {
        guard let value, !(value is NSNull) else { return nil }
        guard let dict = value as? [String: Any] else {
            throw BridgeDecodingError(description: "malformed timer message: timer must be an object or null")
        }
        let timerId = try requiredString(dict, key: "timerId", context: "timer")
        let bookId = try requiredString(dict, key: "bookId", context: "timer")
        let title = try requiredString(dict, key: "title", context: "timer")
        guard let currentPage = exactInt(dict["currentPage"]),
              let pageCount = exactInt(dict["pageCount"]),
              let startedAtMs = exactInt64(dict["startedAtMs"]) else {
            throw BridgeDecodingError(description: "malformed timer message: invalid numeric fields")
        }
        return ReadingActivityAttributes(
            timerId: timerId,
            bookId: bookId,
            title: title,
            currentPage: currentPage,
            pageCount: pageCount,
            startedAtMs: startedAtMs
        )
    }

    /// Decodes a `WKScriptMessage.body`: the page's object as Foundation
    /// values. Throws for anything the contract does not describe.
    static func decode(_ body: Any) throws -> BridgeMessage {
        guard let dict = body as? [String: Any] else {
            throw BridgeDecodingError(description: "message is not an object")
        }
        guard let version = exactInt(dict["v"]), let type = dict["type"] as? String else {
            throw BridgeDecodingError(description: "message needs v and type")
        }
        guard version == 1 else {
            throw BridgeDecodingError(description: "unsupported message version \(version)")
        }
        switch type {
        case "hello":
            return .hello
        case "register":
            return .register(
                uid: try requiredString(dict, key: "uid", context: "register"),
                secret: try requiredString(dict, key: "secret", context: "register")
            )
        case "timer":
            return .timer(
                uid: try requiredString(dict, key: "uid", context: "timer"),
                timer: try decodeTimerAttributes(dict["timer"])
            )
        case "stopHandled":
            return .stopHandled(timerId: try requiredString(dict, key: "timerId", context: "stopHandled"))
        case "signedOut":
            return .signedOut
        default:
            throw BridgeDecodingError(description: "unknown message type \(type)")
        }
    }
}
