# Direct time tracking integration release

Book Tracker stores one account preference: Neither, Toggl Track, or Threeggle. The preference applies to subsequent reading timers. Threeggle uses the existing timer connection tokens from its Settings page. Tokens remain in the separate secrets database, bound to the active connection revision. No browser-supplied service URL is accepted.

## Coordinated release

1. Deploy Threeggle PR #2 first. Configure a stable `TIME_TRACKING_SERVICE_ID`; do not change it on normal releases. Confirm `/api/time-tracking/v1` reports all seven actions and `readiness: ready` for the intended account. Existing `/api/timer` clients remain supported.
2. Before the first reader rollout, create the server-owned `configuration/timeTracking` document with `{threeggleEnabled: false}`. It is the Threeggle kill switch and nothing else (see [Operator checks](#operator-checks)). Deploy Book Tracker's additive Rules, indexes, Functions, v1/v2 client readers, and audit readers. The production endpoint (Threeggle's deployed HTTPS site endpoint ending in `/api/time-tracking/v1`, a public URL) is the default in `functions/src/threeggleTransport.ts`, used outside the emulator when Functions `THREEGGLE_API_URL` is unset; change it there, in a commit, if Threeggle moves. Do not configure it in a Functions dotenv file: the emulator loads `functions/.env.<project>` as well and refuses a production URL without isolated mode. `npm run release:guard`, the first step of `deploy:backend`, refuses a deploy whose `functions/.env` or `functions/.env.<project>` sets `THREEGGLE_LOCAL_MODE` or any `THREEGGLE_API_URL`. Use `firebase deploy --only firestore:rules,firestore:indexes,functions --force`; `--force` is required for the retry-enabled event triggers. Grant and verify the new trigger's invoker binding as shown below, then verify delivery with all browser clients closed. Follow the existing deployment guide for the app and matching public-profile shell artifacts.
3. Require participating devices to synchronize pending work and reload the new app/PWA. Old strict readers cannot display v2 timer records. Elapsed time alone does not prove an offline device has updated.
4. After both PRs are approved and deployed, set the server-owned configuration to `{threeggleEnabled: true}`. Connect a timer token and active Reading project through Dashboard → Settings → Time tracking. Verify online start/stop, a completed offline interval, and recovery with dedicated test entries. Complete the Toggl provider checks below before relying on Toggl timers.
5. To suspend new Threeggle work, set `threeggleEnabled: false`. Keep v2 readers and workers deployed. Existing stops, durable queue replay, receipt reads, and same-identity credential repair remain available. Do not roll back to a client that cannot read v2 data.

Merging and deployment require the owner's approval. Keep both active worktrees until approval and merge, then remove merged branches/worktrees using the normal cleanup process. The initial release is recorded in [September 14 production deployment](time-tracking-deployment-2026-09-14.md).

### Operator checks

Keep `configuration/timeTracking` on the operator run sheet. `threeggleEnabled: false` refuses new Threeggle starts and connections, in the callables and in the Rules for offline starts. A missing document means the same. None and Toggl timers, stops, queue replay and recovery never read the document, so an absent document, or a device that has never cached it, cannot block them. A Threeggle start waits until the device has seen the document. Subsequent deployments preserve its current values.

The v2 timer writer is the only one; the v1 Toggl writer and the `timerWriteVersion` switch that chose between them are retired. Production still stores `timerWriteVersion: 2`. Readers accept the field with any value and ignore it. `scripts/migrations/migrate-retire-timer-write-version.ts` deletes it (see [MIGRATIONS.md](../MIGRATIONS.md)), but only after every device has loaded the release that stopped reading it, confirmed as in step 3: the earlier bundle requires the field and stops rendering timers without it, and it has no update handover of its own: an installed app kept in memory runs it until the app is relaunched or reloaded, which its network-first worker answers with the new release. Until then leave the field at 2, and change `threeggleEnabled` with an update that keeps it, never a set that drops it.

The new gen2 `timetracking-syncqueue` service needs this binding after its first deployment. Firebase does not create it automatically. See [runtime identities](../functions/src/runtime.ts) and [the existing migration guide](../MIGRATIONS.md).

```sh
gcloud run services add-iam-policy-binding timetracking-syncqueue --project=book-tracker-d8f24 --region=europe-west1 --member=serviceAccount:functions-runtime@book-tracker-d8f24.iam.gserviceaccount.com --role=roles/run.invoker
gcloud run services get-iam-policy timetracking-syncqueue --project=book-tracker-d8f24 --region=europe-west1
```

Confirm that the policy includes the stated identity and role. `npm run release:verify` checks on every release that the Eventarc Pub/Sub subscription pushing to `timetracking-syncqueue` has an ack deadline of at least the trigger's 540 s timeout (it was 600 s on 2026-12-10); a shorter deadline makes Pub/Sub redeliver while the trigger still waits on a lease. With a dedicated test account, submit a completed interval, confirm its queue acceptance, close all browser clients, and verify that the queued operation reaches `synced` through Eventarc. Use a deferred retry to verify delivery after the browser closes. A browser sweep succeeding does not prove trigger delivery works.

Toggl provider smoke checks use dedicated disposable entries after release approval. The automated suite uses mocks and does not establish these external API behaviours:

- Start reading, complete the same entry in Toggl, then stop it from Book Tracker. Confirm the targeted PATCH conflict is reconciled and Add Reading uses Toggl's final duration without extending the entry or stopping a replacement activity.
- Rename a running entry in Toggl and note its project/start. Stop it in Book Tracker while offline, then reconnect. Confirm the stop-only PUT applies the recorded end and preserves the edited title, project and start. This exercises the PUT branch that the default emulator stub does not execute.

`node scripts/toggl-live-probe.ts <token file> [--wait]` runs both contract checks against one disposable entry and deletes it; it refuses to run (or with `--wait`, waits) while a Toggl timer is running. On 2026-12-10 it passed: a stop-only PUT on a running entry answered 200, stopped at the requested end and kept the start and description; the targeted PATCH stop of the completed entry answered 409 and left its duration unchanged.

Record observed HTTP outcomes and final intervals without tokens or activity descriptions. If the provider differs from the expected PATCH-409/read or partial-PUT contract, stop the rollout and reconcile the dedicated entries before using Toggl timers. These live checks remain release gates, not claims of production testing in this PR.

## Data and recovery

`users/{uid}.timeTracking` stores the provider, revision and remote identity/project. `timerLifecycle/current` remains the sole account-wide timer claim. `timeTrackingQueue/{operationId}` retains original intents, the first prepared request, retry state and reviewed-successor links. `timerOperations/{operationId}` provides immutable acceptance evidence for every v2 operation, including local-only timers. `timeTrackingResults/{operationId}` stores private remote snapshots and reviewed corrections. These records have no TTL in the first release and are removed by account deletion.

The browser's separate IndexedDB timer outbox persists before submitting an atomic Firestore batch or callable. Reconciliation runs from the authenticated app layout, including direct Settings loads, on reconnect and every five minutes. It uses a per-account Web Lock, waits for pending Firestore writes, and checks durable acknowledgements. A rejected revision stays visible with its original interval; it is never redirected to the newly selected app. Sign-out with unresolved device work offers cancellation or explicit discard and warns about a potentially running remote timer.

The queue trigger keeps Eventarc delivery retryable while a row is pending or leased, so a deferred operation does not depend on an open browser. Worker leases and stored retry times prevent early or concurrent provider requests. While the reading list is visible, the client warms the accept callable, and the context callable when no timer runs, at most once per five minutes each, so a tap rarely waits for an instance to boot. An online operation is claimed by the transaction that accepts it and delivered inline by the accept callable; its first delivery needs no lookup, because the request has never been sent before. The trigger checks a leased row with a plain read rather than a claim transaction, so it never contends with that callable. Terminal and resolved rows end delivery.

Connection changes require an idle claim and resolved legacy/v2 queues. Credentials are staged before activating a revision, and the previous token is deleted only after the revision transaction commits. Repair preserves the account/project/revision. A terminal failure can be acknowledged after checking the remote outcome. A reviewed non-applied completed export gets one linked successor with a new request ID; transport retries retain the old ID and exact prepared body. Uncertain Toggl creates are never blindly recreated.

Legacy terminal create acknowledgements retain the original queue record and a server-owned `legacyResolution`; correlated stop recovery records that resolution while clearing its matching claim. Acknowledged records use the server-only `acknowledged` status, so unresolved-activity queries exclude them before applying the result limit. Client writes, workers and sweeps cannot remove or rearm an acknowledgement.

A stop opens the reading form at once with this device's interval, marked as an estimate. An online remote stop then replaces it with the worker's confirmed interval unless the reader has already edited the minutes; a remote operation still pending after 15 seconds keeps the marked estimate. Leaving the page cancels that page's confirmation listeners without cancelling the saved operation. Failure and reviewed-successor states close the form and direct the reader to recovery instead of presenting a final duration.

A permanently refused online submission also closes the reading form and keeps the device operation available for recovery. A recovered Threeggle start that already finished appears under Settings → Time tracking → Completed remotely with its confirmed interval. The reader can add that time or acknowledge it as already accounted for; neither action re-exports the interval. Original receipts remain available after acknowledgement.

V2 online Toggl stops use the targeted `PATCH /stop` endpoint. A 409 reads the already-completed entry without changing it. Delayed offline stops read the target first, retain an existing completion, and otherwise update only the recorded stop timestamp. They do not send the saved description, project, start, or duration. Toggl's API has no conditional timestamp update, so a simultaneous external stop during that offline read/update cannot be made atomic by the consumer. See [Toggl's endpoint contract](https://engineering.toggl.com/docs/track/api/time_entries/). Threeggle provides the stronger atomic targeted-stop guarantee through its transaction and receipts.

Reviewed Threeggle targeted stops require the same service/account but do not require the old configured project to remain active. The producer validates the repaired target. New completed exports still require an active project, including any explicitly reviewed replacement project.

## Local verification

Ordinary Functions tests use an in-process Threeggle stub and a Toggl stub. Setting an endpoint without explicitly selecting isolated mode fails before any request. A real local round trip uses a fresh anonymous Convex backend and:

- Threeggle API/site ports 3320/3321; frontend 5274; no Toggl bridge credential.
- Firebase Auth 9099, Firestore 8080 and Functions 5001 (or a loopback proxy to a different local Functions port).
- Book Tracker `VITE_EMULATOR=1` and Functions `THREEGGLE_LOCAL_MODE=isolated`, `THREEGGLE_API_URL=http://127.0.0.1:3321/api/time-tracking/v1`. The emulator loads `functions/.env`, `functions/.env.<project>` and `functions/.env.local` over the shell's values, so none of them may set a Threeggle variable; delete a leftover `functions/.env.<project>` from before the production endpoint became a code default.
- Disposable test accounts, projects and books only. Load the actual default-database Rules into the emulator; the CLI's multi-database configuration may otherwise warn that it is using permissive rules. Playwright global setup loads the repository Rules explicitly.
- For manual browser testing, the local App Check proxy may inject the same unsigned emulator-only attestation used by Playwright. It must bind only to loopback and forward only to the local Functions port. It is not a production authentication configuration.

Run `npm run validate` from a committed source/build state for the clean-artifact checks. New coverage includes the shared protocol, transport containment, real Firestore transactions, v2 Rules, offline browser start/stop/reload, and multi-tab acknowledgement reconciliation. See the implementation status document for the exact current validation evidence.

## Operational limits

Threeggle allows 31-day completed intervals and at most 256 raw overlap candidates, returning a retained typed rejection for oversized or over-budget intervals. No interval is split or shortened silently. Service clock skew returns retryable `clock_ahead` without a receipt. Book Tracker bounds connection requests, context reads, recovery sweeps, queue rows and provider attempts separately. Retry-limit, credential and conflict states are visible in Settings.

Timer diagnostics contain only provider, operation ID, bounded error code, attempt count and entry keys. Remote titles, token values, original/frozen descriptions and conflict snapshots stay out of issue logs and administrator summaries. The server-only failure event cannot be submitted through the client telemetry allowlist.
