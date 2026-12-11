// Which Firestore tab manager the persistent cache uses (src/lib/firebase/db.ts).
//
// An app on the iPhone or iPad home screen (navigator.standalone) has one
// window and storage separate from Safari's, so nothing else can share its
// cache: it skips multi-tab primary election (the part of the cache most
// exposed to WebKit IndexedDB failures) and takes ownership outright, which
// also lets a reloaded page take over from the one it replaces.
//
// A Safari web app on macOS (Add to Dock, macOS 14+) reports standalone too
// (WebKit bug 257776, "[macOS] Enable Navigator.standalone on macOS") but can
// open several windows over one storage: a second window forcing ownership
// would leave the first one's reads and writes failing. It keeps multi-tab
// sync like any browser tab. iPadOS asks for the desktop site and reports a
// Mac user agent; a touch screen tells it apart from a Mac.
//
// The iPhone app's shell (inShell: src/lib/native/shell.ts) is one web view
// over the app's own storage, opens no other, and does not report
// standalone: it owns the cache like a home-screen app.
export function ownsCacheOutright(
  nav: { standalone?: boolean; userAgent: string; maxTouchPoints: number },
  inShell: boolean,
): boolean {
  if (inShell) return true;
  if (nav.standalone !== true) return false;
  return /\b(?:iPhone|iPad|iPod)\b/.test(nav.userAgent)
    || (/\bMacintosh\b/.test(nav.userAgent) && nav.maxTouchPoints > 1);
}
