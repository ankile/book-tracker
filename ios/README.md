# Book Tracker for iPhone

A native shell around https://book.ankile.com whose job is the reading timer's
Live Activity on the lock screen and in the Dynamic Island. The interface with
the web page and the backend is `docs/ios-live-activity.md`.

- `App/`: the app. A full-screen `WKWebView` whose UI delegate
  (`Web/PageUIDelegate.swift`) opens new windows and shows the page's
  `alert()` and `confirm()` (WebKit shows neither by itself, and `confirm()`
  would answer false), the `bookTracker` bridge
  (`Bridge/`), the Live Activity controller and its ActivityKit seam
  (`LiveActivity/`), the token reporter (`Reporting/`), Keychain storage
  (`Storage/`), the gate that holds the start until the phone's first unlock
  (`StartGate.swift`) and the DEBUG bridge harness (`Debug/harness.html`).
- `Widget/`: the widget extension: lock screen and Dynamic Island views.
- `Shared/`: compiled into both targets: `ReadingActivityAttributes` and the
  Stop intent.
- `Tests/`: unit tests. `FakeActivityKit.swift` stands in for ActivityKit, so
  the controller and the bridge handler are tested without a Live Activity.

The Xcode project is generated from `project.yml` and is not committed.

## Requirements

Xcode 26 and [XcodeGen](https://github.com/yonaskolb/XcodeGen)
(`brew install xcodegen`). Minimum iOS is 18.0.

## Generate, build, test

```sh
cd ios
xcodegen generate
xcodebuild build -project BookTracker.xcodeproj -scheme BookTracker \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  -derivedDataPath ~/Library/Developer/Xcode/DerivedData/BookTracker
xcodebuild test -project BookTracker.xcodeproj -scheme BookTracker \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  -derivedDataPath ~/Library/Developer/Xcode/DerivedData/BookTracker
```

Run `xcodegen generate` again after adding, moving or deleting a file.

## Run in the simulator

```sh
APP=~/Library/Developer/Xcode/DerivedData/BookTracker/Build/Products/Debug-iphonesimulator/BookTracker.app
xcrun simctl boot "iPhone 17 Pro"; open -a Simulator
xcrun simctl install booted "$APP"
xcrun simctl launch booted com.ankile.booktracker                    # the real site
xcrun simctl launch booted com.ankile.booktracker -BridgeHarness     # the bridge harness (Debug only)
```

The harness is a bundled page served as the app's origin, so it passes the same
origin check as the site. Its buttons send `hello`, `timer` (a new timer or
`null`), `stopHandled` and `signedOut`, and it logs every reply and every
`booktracker-native` stop event. It never sends `register`, so nothing is
reported to the backend. Lock the simulator (Device > Lock, or Cmd-L) to see the
Live Activity.

Two more Debug launch arguments drive the harness without taps:
`-BridgeHarnessAutostart` starts a timer once the harness loads, and
`-SimulateStopAfter <seconds>` performs the Stop intent in the app's process,
as a lock screen tap would. Nothing can tap the simulator's lock screen from
the command line.

```sh
xcrun simctl launch booted com.ankile.booktracker -BridgeHarness -BridgeHarnessAutostart -SimulateStopAfter 15
```

Push-started activities and end pushes need a real device.

## Install on a device

1. Create `ios/Local.xcconfig` (gitignored) with your team id:

   ```
   DEVELOPMENT_TEAM = ABCDE12345
   ```

2. `xcodegen generate`, open `BookTracker.xcodeproj`, pick the device, and Run
   with the Debug configuration. Automatic signing registers
   `com.ankile.booktracker` and `com.ankile.booktracker.LiveActivity` and turns
   on Push Notifications for the app id.

Debug builds report `environment: "development"` (APNs sandbox) and sign with
`aps-environment = development`. Release builds report `"production"` and need
a distribution profile with `aps-environment = production`; a Release build
signed with a development profile fails signing on purpose, because its tokens
would be sandbox tokens labelled production.

On the phone, Settings > Book Tracker > Live Activities must be on. The first
activity a push starts shows Always Allow and Don't Allow under it on the lock
screen. Tap Always Allow: until then iOS gives the app no update token for
push-started activities, and a stop on another device cannot end them
(`docs/ios-live-activity.md`, Known limits).

## Drive a device from the command line

Nothing can tap a phone, but `devicectl` can move the app between states on an
unlocked, paired device:

```sh
xcrun devicectl device process launch --device <id> --terminate-existing com.ankile.booktracker
xcrun devicectl device process launch --device <id> com.apple.mobilesafari   # puts Book Tracker in the background
xcrun devicectl device process launch --device <id> --console -- com.ankile.booktracker -BridgeHarness
```

`--console` streams the app's stderr, not its `Logger` output. Installing a
build removed the running Live Activity when tried on iOS 26.
