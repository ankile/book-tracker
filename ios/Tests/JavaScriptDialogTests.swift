import UIKit
import WebKit
import XCTest
@testable import BookTracker

@MainActor
final class JavaScriptDialogTests: XCTestCase {
    private var window: UIWindow!
    private var base: UIViewController!

    override func setUp() async throws {
        window = UIWindow(frame: UIScreen.main.bounds)
        base = UIViewController()
        window.rootViewController = base
        window.makeKeyAndVisible()
    }

    override func tearDown() async throws {
        base.dismiss(animated: false)
        window.isHidden = true
        window = nil
        base = nil
    }

    /// Runs the main run loop until `condition` holds, or fails after `timeout`.
    private func waitUntil(_ timeout: TimeInterval = 10, _ condition: () -> Bool, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() && Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertTrue(condition(), line: line)
    }

    /// Taps a dialog button the way UIKit does: runs its action's handler
    /// (a private property, read here and nowhere in the app).
    private func tap(_ title: String, in alert: UIAlertController) throws {
        typealias Handler = @convention(block) (UIAlertAction) -> Void
        let action = try XCTUnwrap(alert.actions.first { $0.title == title })
        let handler = unsafeBitCast(try XCTUnwrap(action.value(forKey: "handler")) as AnyObject, to: Handler.self)
        handler(action)
    }

    func testConfirmOffersCancelAndOkAndAlertOnlyOk() {
        XCTAssertEqual(JavaScriptDialog.choices(cancellable: true), [
            .init(title: "Cancel", style: .cancel, result: false),
            .init(title: "OK", style: .default, result: true),
        ])
        XCTAssertEqual(JavaScriptDialog.choices(cancellable: false), [
            .init(title: "OK", style: .default, result: true),
        ])
    }

    func testCancelAnswersFalseAndOkTrue() throws {
        var answers: [Bool] = []
        let alert = JavaScriptDialog.controller(
            message: "Delete this book?",
            choices: JavaScriptDialog.choices(cancellable: true)
        ) { answers.append($0) }
        XCTAssertEqual(alert.message, "Delete this book?")
        XCTAssertEqual(alert.preferredStyle, .alert)
        XCTAssertEqual(alert.actions.map(\.style), [.cancel, .default])
        try tap("Cancel", in: alert)
        try tap("OK", in: alert)
        XCTAssertEqual(answers, [false, true])
    }

    func testAPageNotYetInAWindowIsAnsweredFalseAtOnce() {
        var answers: [Bool] = []
        JavaScriptDialog.present(message: "Delete?", cancellable: true, over: UIViewController()) { answers.append($0) }
        XCTAssertEqual(answers, [false])
    }

    func testTheDialogGoesOverWhatThePageIsPresenting() throws {
        let sheet = UIViewController()
        base.present(sheet, animated: false)
        waitUntil { sheet.viewIfLoaded?.window != nil }
        var answers: [Bool] = []
        JavaScriptDialog.present(message: "Delete?", cancellable: true, over: base) { answers.append($0) }
        let shown = try XCTUnwrap(sheet.presentedViewController as? UIAlertController)
        XCTAssertEqual(shown.message, "Delete?")
        XCTAssertEqual(answers, [], "waits for the reader")
    }

    func testADialogDuringADismissalWaitsForItThenShows() {
        let sheet = UIViewController()
        base.present(sheet, animated: false)
        waitUntil { sheet.viewIfLoaded?.window != nil }
        sheet.dismiss(animated: true)
        XCTAssertNotNil(sheet.transitionCoordinator, "the dismissal is under way")
        JavaScriptDialog.present(message: "Delete?", cancellable: true, over: base) { _ in }
        waitUntil { (self.base.presentedViewController as? UIAlertController)?.message == "Delete?" }
    }

    /// WebKit calls the delegate only if its methods match WKUIDelegate's
    /// exactly; a near miss compiles and is never called.
    func testWebKitAsksTheDelegateForConfirmAndAlert() throws {
        let delegate = PageUIDelegate(host: base) { _ in }
        let webView = WKWebView(frame: base.view.bounds)
        webView.uiDelegate = delegate
        base.view.addSubview(webView)
        webView.loadHTMLString("<html><body></body></html>", baseURL: nil)
        waitUntil { !webView.isLoading }

        var confirmed: Any?
        webView.evaluateJavaScript("confirm('Delete this book?')") { result, _ in confirmed = result }
        waitUntil { (self.base.presentedViewController as? UIAlertController)?.message == "Delete this book?" }
        try tap("OK", in: XCTUnwrap(base.presentedViewController as? UIAlertController))
        base.dismiss(animated: false)
        waitUntil { confirmed != nil }
        XCTAssertEqual(confirmed as? Bool, true)

        var alerted: Any?
        webView.evaluateJavaScript("alert('The stop failed.'); 'answered'") { result, _ in alerted = result }
        waitUntil { (self.base.presentedViewController as? UIAlertController)?.message == "The stop failed." }
        try tap("OK", in: XCTUnwrap(base.presentedViewController as? UIAlertController))
        base.dismiss(animated: false)
        waitUntil { alerted != nil }
        XCTAssertEqual(alerted as? String, "answered")
    }
}
