# Client diagnostics

Capture is opt-in and local. No diagnostic events are sent to Firestore or another server. Do not enable raw SDK debug logs or save HAR files, which can include documents and credentials.

For application subscriptions, open the app's developer console and run `window.bookTrackerDiagnostics.start()`. Then navigate through the pages involved, without reloading the tab. Capture expires after ten minutes and retains at most 500 events in memory. Run `window.bookTrackerDiagnostics.download()` to save the current ring to a local JSON file. Use `.stop()` to stop recording, or `.clear()` to stop and erase it. Reloading erases the capture. Starting capture does not restart any existing subscription, so existing listeners first appear when their next snapshot arrives or they stop.

Exports contain static query labels, start/stop events, snapshot sizes and cache/write metadata, allowlisted error codes, visibility and online state, a random capture and tab ID, origin category, and the emitted module filename identifying the build. They exclude query paths, user identifiers, documents, credentials and raw errors. Metadata is recorded on snapshots normally delivered to the application; the diagnostic does not request extra metadata-only callbacks. Snapshot sizes are not billed reads.

For a separate short wire diagnostic, use an already running, explicitly debugging-enabled Chromium browser with one matching application tab. This command attaches through a localhost CDP endpoint, observes 60 seconds, and disconnects without navigating or reloading:

```
node diagnostics/captureListen.ts http://127.0.0.1:9222 https://book.ankile.com /tmp/book-listen-summary.json
```

The output file must not already exist. It is created with owner-only permissions. Only numeric summaries are saved: target additions, targets with resume state, RESET events, existence filters, document changes/deletes/removes, and malformed/oversized payload counts. Payloads are processed transiently in memory and never written or printed. It uses CDP streaming to summarize complete WebChannel frames while Listen responses remain open. UTF-8 chunks and the initial buffered prefix are combined transiently, then discarded after each summary. Storage is capped at 2 MB per stream and 4 MB across streams, with at most 32 streams and pending streaming commands. Requests that predate capture, have partial frames at expiry, exceed these limits, or cannot enable streaming are incomplete evidence, not zero transfers. The export reports incomplete requests/streams, dropped streams and streaming failures. An unavailable streaming API produces an explicit incomplete-capture warning. In particular, an empty capture cannot establish successful resumptions. No browser request headers, raw URLs, document IDs or resume tokens appear in the output.

Match export timestamps with Monitoring's minute-level query reads/listener counts. A target with resume state followed by RESET is a different hypothesis from repeated starts without resume state. Aggregate counters cannot pair a reset with a particular target, and transferred document counts alone do not establish billing. Review summaries before sharing them; keep captures out of version control.

Streaming API reference: [Chrome DevTools Protocol Network.streamResourceContent](https://chromedevtools.github.io/devtools-protocol/tot/Network/#method-streamResourceContent).

## Launch and resume timings

The signed-in app records how long a launch takes and how quickly the live channel answers after the app comes back from the background. Like the subscription capture, this stays in the tab: nothing is uploaded or persisted, and no user identifiers or documents are recorded. It needs no `.start()`. It is meant for the installed app on a phone with Safari Web Inspector attached, where the marks also appear in the timeline.

Once a user is signed in, run `window.bookTrackerDiagnostics.launch()` in the console. It returns a JSON object:

- `version` (currently `1`) and `standalone` (whether the page runs as a home-screen app).
- `marks`: User Timing marks named `book-tracker:<name>`, each recorded once per page load. `at` is milliseconds since the navigation started; some marks carry a `detail` object.
  - `module-start`: the launch-timing module ran, which happens as the signed-in app's code loads.
  - `shell`: the app shell was created. `detail.resuming` is true when the device had a persisted session, so the app layout was drawn straight away instead of the splash screen.
  - `auth-first`: Auth reported its first state. `detail.signedIn` says whether a user was signed in.
  - `books-first`: the first snapshot of the books list. `detail.fromCache` says whether it came from the local cache.
  - `books-server`: the first books snapshot confirmed by the server.
- `resumes`: up to the last 20 resume samples (see below).
- `events`: up to the last 60 local performance events (`name`, `at` ms since navigation start, optional `ms` duration and bounded `detail` counts/enums) covering online Threeggle starts (`timer-start`), online timer stops (`timer-stop`), word-estimate fetches (`word-estimates`), and history-listener warm-grace lifecycle (`history-listener`).
- `storagePersisted`: the browser's answer to the persistent-storage request made after sign-in (`true`, `false` or `unsupported`), or `not requested`.

Each time the app returns to the foreground after at least 30 seconds hidden, the probe times a server read of the user's own document over the live channel and appends a sample: `hiddenMs` (how long the app was hidden), `serverMs` (from becoming visible to the read settling; `null` while it is pending), `outcome` (`pending`, `server` or `failed`), and on failure `code` (the error code, or `unknown`). A sample that stays `pending` or has a long `serverMs` points at a channel that stalled after resume. The probe's own read may wake the channel, so treat `serverMs` as a lower bound.

Cost: the books marks share the books list's own query, so they add no reads and stop listening once the server has answered. Each measured resume costs one document read.

The marks and probe are defined in `src/lib/launch-timing.ts` and `src/lib/firebase/launchProbe.ts`; `src/lib/components/AppShell.svelte` and `src/lib/firebase/auth.ts` record the `shell` and `auth-first` marks.
