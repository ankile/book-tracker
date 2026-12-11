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
    private struct Envelope: Decodable {
        let v: Int
        let type: String
    }

    private struct Register: Decodable {
        let uid: String
        let secret: String
    }

    private struct Timer: Decodable {
        let uid: String
        let timer: ReadingActivityAttributes?
    }

    private struct StopHandled: Decodable {
        let timerId: String
    }

    /// Decodes a `WKScriptMessage.body`: the page's object as Foundation
    /// values. Throws for anything the contract does not describe.
    static func decode(_ body: Any) throws -> BridgeMessage {
        guard JSONSerialization.isValidJSONObject(body) else {
            throw BridgeDecodingError(description: "message is not an object")
        }
        let data = try JSONSerialization.data(withJSONObject: body)
        let decoder = JSONDecoder()
        let envelope: Envelope
        do {
            envelope = try decoder.decode(Envelope.self, from: data)
        } catch {
            throw BridgeDecodingError(description: "message needs v and type: \(error)")
        }
        guard envelope.v == 1 else {
            throw BridgeDecodingError(description: "unsupported message version \(envelope.v)")
        }
        do {
            switch envelope.type {
            case "hello":
                return .hello
            case "register":
                let m = try decoder.decode(Register.self, from: data)
                return .register(uid: m.uid, secret: m.secret)
            case "timer":
                let m = try decoder.decode(Timer.self, from: data)
                return .timer(uid: m.uid, timer: m.timer)
            case "stopHandled":
                return .stopHandled(timerId: try decoder.decode(StopHandled.self, from: data).timerId)
            case "signedOut":
                return .signedOut
            default:
                throw BridgeDecodingError(description: "unknown message type \(envelope.type)")
            }
        } catch let error as BridgeDecodingError {
            throw error
        } catch {
            throw BridgeDecodingError(description: "malformed \(envelope.type) message: \(error)")
        }
    }
}
