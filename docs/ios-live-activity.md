# iPhone app and reading Live Activity

Book Tracker's iPhone app is a native shell around the web app. It exists so
the running reading timer can appear as a Live Activity on the lock screen and
Dynamic Island, with a Stop button that opens the app on the Add Reading form.

This document is the interface contract between the three parts: the shell
(`ios/`), the web bridge (`src/lib/native/`), and the backend
(`functions/src/liveActivity*.ts`). Change it in the same commit as any change
to those interfaces.

## Shape

- The shell hosts `https://book.ankile.com` in a `WKWebView`. All timer logic
  (outbox, providers, recovery) stays in the web code. The shell has no
  Firebase SDK and no Firebase session.
- The web page mirrors the account's timer claim to the shell. The shell starts
  and ends the Live Activity from that, so a start on the phone shows at once
  and works offline.
- A backend trigger on the timer claim sends APNs pushes, so a timer started or
  stopped on another device starts or ends the Live Activity on the phone.
- The shell reports its push tokens to the backend with a per-device secret
  that the signed-in web page mints for it.

Minimum iOS is 18.0. The app is installed from Xcode; it is not on the App
Store.

## Identifiers

| Thing | Value |
|---|---|
| App bundle id | `com.ankile.booktracker` |
| Widget extension bundle id | `com.ankile.booktracker.LiveActivity` |
| APNs topic | `com.ankile.booktracker.push-type.liveactivity` |
| Activity attributes type | `ReadingActivityAttributes` |
| Script message handler | `bookTracker` |
| Web origin | `https://book.ankile.com` |
| Report endpoint | `https://europe-west1-book-tracker-d8f24.cloudfunctions.net/liveactivity-report` |

The signing team id lives in the gitignored `ios/Local.xcconfig`.

## Which timers show

Only v2 claims drive the Live Activity. For a claim document
`users/{uid}/timerLifecycle/current`:

```
shownTimerId(claim) =
  claim.version == 2 && claim.state == "active"
    && claim.timer.state in {"local", "starting", "remote"}
      ? claim.timer.timerId
      : null
```

Every other state (`idle`, `stopping`, `outcome-unknown`, any v1 claim) shows
nothing. The web bridge and the backend trigger both use this rule.

## Web ↔ shell bridge

The web page detects the shell by
`window.webkit?.messageHandlers?.bookTracker`. The handler replies
(`WKScriptMessageHandlerWithReply`), so `postMessage` returns a promise.
Every message carries `v: 1`. All times are integer epoch milliseconds.

### Web → shell

| `type` | Fields | Reply | Meaning |
|---|---|---|---|
| `hello` | none | `{deviceId, registeredUid, environment, pendingStop}` | Sent once per page load. `registeredUid` is the uid the stored secret belongs to, or `null`. `environment` is `"development"` or `"production"`. `pendingStop` is `{timerId, atMs}` or `null`. |
| `register` | `uid`, `secret` | `{}` | The shell stores the secret in the Keychain and reports its tokens. |
| `timer` | `uid`, `timer` | `{registeredUid}` | The full desired state. `timer` is `null` or `{timerId, bookId, title, currentPage, pageCount, startedAtMs}`. `startedAtMs` is the timer's start on the phone's clock (its elapsed time on the server's clock, counted back from now) once the page's copy of the book has the timer, and the claim's start as stamped until then. Sent on every change while the page is visible, and whenever it becomes visible. The reply names the uid the shell is registered to now, or `null`; the page registers again when it is not the signed-in uid. |
| `stopHandled` | `timerId` | `{}` | The page consumed a stop request; the shell clears `pendingStop`. If the page's last `timer` message still shows that timer, the stop did not happen and the shell sets the frozen clock running again. |
| `signedOut` | none | `{}` | The shell ends its activities and drops its registration at once. It keeps the secret only to send `unregister`, and deletes it when that is answered. |

`deviceId` is a UUID the shell generates once and keeps in the Keychain.

The shell reconciles on each `timer` message: it starts an activity for a
timer it does not show, ends activities for any other timer id, and leaves a
matching one alone. It never shows two activities for one `timerId`; if a push
starts a duplicate it ends the newer one.

The page's word is only good while the page is in front. A hidden page sends
no `timer` message, the shell ignores one that arrives while the app is in
the background, and when the app goes to the background the shell forgets
the desired timer. Until the next `timer` message it only removes duplicates.
Otherwise an activity started by a push while the app is suspended would be
ended against a stale "no timer".

For the same reason the page speaks only from a confirmed claim: a snapshot
the server has confirmed since the page last became visible, or one this
device wrote. Two things can make what the page holds older than the timer:

- The page keeps an offline cache, and when the app opens its first snapshot
  comes from that cache. A claim served from the cache alone produces no
  `timer` message. A book missing from the cache alone is not treated as
  missing; a cached book is good enough to show.
- A page in the background is suspended and hears nothing. It stops listening
  to the claim when it is hidden and listens anew when it is shown, so the
  claim it confirmed before it left is never used after it returns.

### Shell → web

A stop request reaches the page two ways, and the page treats them the same:

- Page already loaded: `window.dispatchEvent(new CustomEvent("booktracker-native", {detail: {v: 1, type: "stop", timerId, atMs}}))`.
- Page loading: the `hello` reply's `pendingStop`.

`atMs` is when the reader tapped Stop on the lock screen. The page navigates to
`/` if needed and runs the normal stop flow for the book whose timer has that
`timerId`, using `min(Date.now(), max(atMs, timer start))` as the stop time.
All three are on the phone's clock: the timer start is the provider's or the
starting device's stamp moved onto it, so a phone clock that is off does not
stretch a short session to the clocks' difference.
The Add Reading form opens with the minutes prefilled, exactly as an in-app
stop does. The page then sends `stopHandled`.

The request waits until it can be decided:

- The confirmed claim shows another timer or none: the timer is over, and the
  request is dropped and acknowledged with `stopHandled`.
- The confirmed claim shows the timer: the stop runs as soon as a book has it
  and it is no longer `starting`.
- No confirmed claim, device online: the request waits for one. This is the
  case while the page loads and for as long as it is hidden. The books it has
  may be from before the timer started or stopped elsewhere.
- No confirmed claim, device offline: the stop runs if a book in the cache
  has the timer, and otherwise waits.

## Registration callable

`liveactivity-registerdevice` is an authenticated callable with
`enforceAppCheck: true`.

- Request: `{deviceId}` (a UUID).
- Response: `{secret}`, 32 random bytes, base64url.
- Effect: writes `liveActivityDevices/{uid}/devices/{deviceId}` in the
  `secrets` database with the SHA-256 of the secret, replacing any earlier
  record for that device.

The page calls it when the `hello` reply or a `timer` reply reports a
`registeredUid` other than the signed-in uid, then sends `register`.

## Report endpoint

The shell posts JSON to the report endpoint. It works in the background, with
no web page loaded.

```
{
  "v": 1,
  "uid": "...", "deviceId": "...", "secret": "...",
  "environment": "development" | "production",
  "pushToStartToken": "<hex>",                       // optional
  "activities": [{"timerId": "...", "updateToken": "<hex>" | null}],  // optional, upsert
  "ended": ["<timerId>"],                            // optional, remove
  "unregister": true                                 // optional, delete the device
}
```

| Status | Meaning |
|---|---|
| 204 | Applied. |
| 400 | Malformed body. |
| 401 | Unknown device or wrong secret. The shell drops its registration; the next `hello` reports `registeredUid: null`. |

When an `activities` entry arrives for a timer the claim says is over, the
endpoint sends an end push to that token at once and stores nothing for it.
This closes the gap where a push-started activity reports its token after the
timer already stopped. A timer is over when the idle claim's `cleared.timerId`
names it, or when it is the active timer in a state that is not shown. A
timer the claim does not name is not over, and its entry is stored so the
trigger does not push a second start to that phone. The phone shows a timer
it started before that write reaches the server, and after an offline stop
and start the claim can still name the timer before it.

A request the shell could not deliver (offline) is retried when the network
returns and on the next foreground. What waits in `UserDefaults` is the change
and the uid it was for, never the secret: that is read from the Keychain when
the change is sent, and a change queued for an account the device no longer
reports for is dropped unsent. A sign-out waits in the Keychain with the
secret it must be sent with, is sent before any queued change, and is dropped
once the endpoint answers 204, 400 or 401.

## Device record

`liveActivityDevices/{uid}/devices/{deviceId}` in the `secrets` database, which
no client can read or write:

```
{
  secretHash: string,
  environment: "development" | "production" | null,
  pushToStartToken: string | null,
  activities: { [timerId]: { updateToken: string | null, reportedAt: Timestamp } },
  createdAt: Timestamp, updatedAt: Timestamp
}
```

A key in `activities` means that device shows that timer. Account deletion
removes `liveActivityDevices/{uid}` recursively.

## Sync trigger

`liveactivity-sync` is a gen2 Firestore trigger on
`users/{uid}/timerLifecycle/current` in the default database. It compares
`shownTimerId` before and after the write.

- Unchanged: nothing.
- A new shown timer: wait 6 seconds, read the claim again, and stop if it no
  longer shows that timer. Then read the book and send a start push to every
  device that has a `pushToStartToken` and no `activities[timerId]`. The wait
  lets the phone that started the timer report that it already shows it. If
  the phone loses that race it gets a second activity, which the shell ends.
- A timer no longer shown: send an end push to every device with an
  `updateToken` for it, and remove that `activities` entry from every device.

APNs answering 410, or 400 with `BadDeviceToken`, removes that token from the
device record. APNs answering 429, 500 or 503 did not take the push for now:
it is sent again after 1 second and again after 3 more, then given up.

## APNs requests

Sent over HTTP/2 with a token (`.p8`) signed as an ES256 JWT. The host follows
the device's `environment`: `api.sandbox.push.apple.com` for development,
`api.push.apple.com` for production. Headers: `apns-push-type: liveactivity`,
`apns-topic` as above, `apns-priority: 10`.

Start, to a push-to-start token:

```
{"aps": {
  "timestamp": <epoch seconds>,
  "event": "start",
  "attributes-type": "ReadingActivityAttributes",
  "attributes": {"timerId", "bookId", "title", "currentPage", "pageCount", "startedAtMs"},
  "content-state": {"phase": "running", "stoppedAtMs": null},
  "stale-date": <start + 8 hours, epoch seconds>,
  "alert": {"title": "<book title>", "body": "Reading timer started"},
  "input-push-token": 1
}}
```

End, to an activity's update token:

```
{"aps": {
  "timestamp": <epoch seconds>,
  "event": "end",
  "content-state": {"phase": "stopped", "stoppedAtMs": <ms>},
  "dismissal-date": <now, epoch seconds>
}}
```

`input-push-token` makes iOS issue an update token for the activity the push
starts; without it no later push could end that activity.

`attributes` and `content-state` keys match the Swift property names exactly.
Times inside them are integer milliseconds, never `Date`, so the default
`JSONDecoder` date strategy cannot misread them.

The key, key id and team id are function secrets: `APNS_AUTH_KEY`,
`APNS_KEY_ID`, `APNS_TEAM_ID`.

## Lock screen behaviour

- Shows the book title, `currentPage / pageCount`, and elapsed time counted
  from `startedAtMs` by the system, with no updates needed.
- Stop is a `LiveActivityIntent` that opens the app. It records the tap time,
  sets the activity to `phase: "stopped"` so the clock freezes, and hands
  `{timerId, atMs}` to the page as described above.
- Tapping the activity anywhere else opens the app.
- The shell ends the activity when the page reports no running timer.
- A timer tracked in Threeggle creates a Threeggle entry, and Threeggle's
  iPhone app has a Live Activity of its own. It shows none for an entry Book
  Tracker started (key `book-tracker:…`), so this activity is the only one
  for a reading timer. Threeggle's stop would end its entry without telling
  Book Tracker.

## Known limits

- An activity's start (`startedAtMs`) is an ActivityKit attribute, fixed when
  the activity starts. A push-started activity, the usual case for a timer
  started on another device, counts from the start the trigger stamped on the
  server's clock, and so does one the app started before its copy of the book
  had the timer. A phone clock that is off shifts their running time by the
  difference; iOS's automatic time keeps it under a second. The stop time the
  page records is corrected either way.

- iOS withholds the update token of a push-started activity until the reader
  has tapped Always Allow under one on the lock screen. Until then the
  activity is reported with no token and a stop on another device cannot end
  it: it ends when the app is next opened, or goes stale 8 hours after the
  timer started. An activity the phone starts itself gets its token at once.
  Seen on iOS 26 (2026-12-11): the token arrived the second the prompt was
  answered. The first answer did not carry over to the next activity; the
  second did, and later push-started activities reported a token within two
  seconds, whether the app was suspended or had been terminated by the
  system.
- An app the reader force-quit is not woken by a start push, so it reports no
  update token either, with the same result.
- If a start push launches the app on a restarted phone before its first
  unlock, the Keychain and the app's stored state are still closed. The shell
  starts nothing until they open: on the system's notice of the first unlock,
  or when the app is next brought to the screen. The activity is reported
  then, so a stop on another device before that cannot end it. The waiting is
  tested against a stand-in for the Keychain; a restarted phone has not been
  tried.
- The Stop button has been tried on iOS 26 only.
- The trigger is not redelivered, and a push that got no answer from APNs is
  not sent again, because either could start a second activity on a phone
  that cannot remove it. A start or end push lost that way, to a crash, or to
  APNs refusing it for more than a few seconds stays lost; the shell corrects
  itself when the app is opened.

## Seen in production

One real timer on 2026-12-11, iOS 26, read from the function logs:

- Start: the phone had reported nothing 6 seconds after the timer started,
  so the trigger sent one start push, 8 seconds after the start. APNs
  accepted it, and the phone reported the activity within a second and again
  two seconds later.
- Stop: the reader tapped Stop on the lock screen and the app opened, but no
  form did; the stop accepted 6 seconds later was made by hand in the app.
  The timer had started on another device while the app was closed, so the
  page's cache still said "no timer". The page passed that on, which ended
  the activity, and dropped the stop request because no cached book had the
  timer. The page has waited for a confirmed claim since. An app left in
  the background would have lost the stop the same way, to the claim it had
  confirmed before the timer started; that is closed too.
- The phone reported the activity ended before the trigger ran, so the
  trigger had nothing to end and sent no push.

A second timer the same day, read from the phone's system log
(`log collect --device`): Threeggle's Live Activity appeared 2 seconds after
the start and this app's 10 seconds after. The reader tapped Stop on
Threeggle's, which ended the Threeggle entry and left Book Tracker's timer
running; this app's Stop intent never ran. The stop made later in the app
got `already_stopped` with Threeggle's end time. Threeggle has shown no Live
Activity for a Book Tracker timer since (Threeggle PR #20).

A third timer the same day, after both fixes, read from the phone's log and
the function logs: only this app's Live Activity appeared, 10 seconds after
the start on another device. The reader opened the app, locked the phone and
tapped Stop on the lock screen three seconds later. The Stop intent ran, the
app came to the front and the Add Reading form opened; the stop reached the
server 0.8 seconds after the tap, with the tap time as its end, and Threeggle
answered `stopped`. That is the case of an app left in the background.

Not yet seen with a real timer:

- Stop on the lock screen opening the Add Reading form with the app closed
  (a cold launch). It is tested in a browser that plays the shell's part,
  with the server's answer held back.
- A stop on another device ending the phone's activity through the trigger.
  An end push built by the same code and sent by hand removed the activity in
  about a second.

## Release

- Function secrets, created before the first deploy: `APNS_AUTH_KEY` (the
  `.p8` text), `APNS_KEY_ID`, `APNS_TEAM_ID`, each readable by the functions
  runtime service account.
- `liveactivity-sync` is a new gen2 trigger. After its first deploy it needs
  the same manual `run.invoker` grant as the other triggers (see
  `functions/src/runtime.ts`), or every delivery is refused silently.
- Deploy the functions before or with the web build. A shell that loads a
  page whose callable does not exist yet shows a bridge error on each load.
- The app is installed from Xcode with the Debug configuration, which uses
  the APNs sandbox (`ios/README.md`).

## Not in this version

- Cover art. A push-started activity cannot load images from the network.
- Starting a timer from the lock screen, Control Centre or Shortcuts.
- v1 timer claims.
