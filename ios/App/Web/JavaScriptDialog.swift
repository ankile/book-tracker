import UIKit

/// The page's `alert()` and `confirm()`. WebKit shows neither unless the app
/// does: without this `alert()` shows nothing and `confirm()` answers false,
/// which cancels every delete and every confirmed switch on the site.
/// WebKit needs exactly one answer per dialog, so every path below answers
/// once.
enum JavaScriptDialog {
    struct Choice: Equatable {
        let title: String
        let style: UIAlertAction.Style
        let result: Bool
    }

    /// `confirm()` offers Cancel (false) and OK (true); `alert()` only OK.
    static func choices(cancellable: Bool) -> [Choice] {
        let ok = Choice(title: "OK", style: .default, result: true)
        return cancellable ? [Choice(title: "Cancel", style: .cancel, result: false), ok] : [ok]
    }

    static func controller(message: String, choices: [Choice], answer: @escaping (Bool) -> Void) -> UIAlertController {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        for choice in choices {
            alert.addAction(UIAlertAction(title: choice.title, style: choice.style) { _ in answer(choice.result) })
        }
        return alert
    }

    private static let maxTransitionRetries = 100
    private static let transitionRetryDelay: TimeInterval = 0.05

    /// Shows the dialog over whatever `base` is presenting. Before the page's
    /// view is in a window (it stays in one while the app is in the
    /// background) nothing can be shown: the dialog is answered false at
    /// once, as WebKit would answer it without a dialog, rather than left
    /// waiting. For `alert()` that drops the message.
    @MainActor
    static func present(
        message: String,
        cancellable: Bool,
        over base: UIViewController,
        answer: @escaping (Bool) -> Void
    ) {
        var answered = false
        let answerOnce: (Bool) -> Void = { value in
            guard !answered else { return }
            answered = true
            answer(value)
        }
        present(message: message, cancellable: cancellable, over: base, retriesRemaining: maxTransitionRetries, answer: answerOnce)
    }

    @MainActor
    private static func present(
        message: String,
        cancellable: Bool,
        over base: UIViewController,
        retriesRemaining: Int,
        answer: @escaping (Bool) -> Void
    ) {
        guard base.viewIfLoaded?.window != nil else {
            answer(false)
            return
        }
        var top = base
        while let presented = top.presentedViewController {
            top = presented
        }
        // While a presentation or dismissal is under way (it starts before
        // isBeingDismissed says so), UIKit hangs a new presentation on the
        // controller being dismissed, out of sight, and the dialog would
        // never be answered. Try again once that transition is over.
        if let transition = top.transitionCoordinator {
            guard retriesRemaining > 0 else {
                answer(false)
                return
            }
            var retried = false
            let retry = {
                guard !retried else { return }
                retried = true
                present(
                    message: message,
                    cancellable: cancellable,
                    over: base,
                    retriesRemaining: retriesRemaining - 1,
                    answer: answer
                )
            }
            if !transition.animate(alongsideTransition: nil, completion: { _ in retry() }) {
                DispatchQueue.main.asyncAfter(deadline: .now() + transitionRetryDelay) { retry() }
            }
            return
        }
        top.present(controller(message: message, choices: choices(cancellable: cancellable), answer: answer), animated: true)
    }
}
