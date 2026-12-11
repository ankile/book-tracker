import type {https} from "firebase-functions/v1";

// SEC-014. The `appcheck.monitor` line this used to write (one info line
// per callable invocation) was the evidence for flipping App Check
// enforcement, which happened on 2026-08-30: every callable declares
// `enforceAppCheck: true` (source-pinned in tests/appcheck-client.test.ts),
// so the SDK refuses an unattested call before the handler runs and the
// line could only ever say `present`. A refused call shows up as the SDK's
// `Failed to validate AppCheck token` warning and the platform's 401
// count. Logging is gone; this no-op remains only until the callables in
// toggl.ts, timeTracking.ts and catalog.ts drop their calls, after which
// this file should be deleted.
export function logAppCheckPresence(
  _name: string,
  _context: https.CallableContext,
): void {
  // Intentionally empty: see above.
}
