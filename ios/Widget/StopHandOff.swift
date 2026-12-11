/// The widget extension builds the Stop button but never performs the intent:
/// the system runs a `LiveActivityIntent` in the app's process.
func handOffStop(timerId: String, atMs: Int64) async {
    preconditionFailure("StopReadingIntent must run in the app process")
}
