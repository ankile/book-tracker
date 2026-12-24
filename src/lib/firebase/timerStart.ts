import type { Connection } from "../../../shared/timeTracking.ts";
import {
  inspectResult,
  newTimerIntent,
  pendingOperation,
  readStartReceipt,
  startReceiptFromResponse,
  startsInFlight,
  submitTimerOperation,
} from "./timeTracking.ts";
import { timerContextForStart, unreachable } from "./timerWarmup.ts";
import { addError } from "../stores/errors.ts";
import { recordPerf } from "../launch-timing.ts";

// Context failures that say nothing about the running activity
// (timerWarmup.ts) take the path an offline tap takes: a local timer whose
// interval is exported on stop.

type Expected = { key: string; version: string } | null;

// Start a version 2 timer. A Threeggle reader confirms before reading
// replaces a running activity (owner decision: keep the switch prompt).
// `confirmSwitch` asks; `starting` runs just before each submission.
export async function startTimerV2(input: {
  uid: string;
  bookId: string;
  title: string;
  connection: Connection;
  confirmSwitch: (description: string) => boolean;
  starting: () => void;
}): Promise<void> {
  const { uid, bookId, title, connection } = input;
  const submit = async (method: "batch" | "accept", expected: Expected) => {
    const intent = newTimerIntent(bookId, title, connection);
    input.starting();
    const { delivery } = await submitTimerOperation(
      pendingOperation(uid, intent, method, null, expected),
    );
    return { intent, delivery };
  };
  if (!navigator.onLine || connection.provider === "none") {
    await submit("batch", null);
    return;
  }
  if (connection.provider !== "threeggle") {
    await submit("accept", null);
    return;
  }
  let data: unknown;
  try {
    data = await timerContextForStart(Date.now(), connection.revision);
  } catch (error) {
    if (!unreachable(error)) throw error;
    addError(
      "Threeggle could not be reached, so this timer runs on this device. Its time is sent to Threeggle when you stop it.",
    );
    await submit("batch", null);
    return;
  }
  const current = inspectResult(data).context.current;
  let expected: Expected = null;
  if (current !== null) {
    if (!input.confirmSwitch(current.description)) return;
    expected = { key: current.key, version: current.version };
  }
  // The observed activity may be a prefetched snapshot. Threeggle switches
  // only if it still matches and otherwise refuses with what is running now,
  // so a stale snapshot costs one more round trip, never a wrong switch.
  for (;;) {
    const started = performance.now();
    const { intent, delivery } = await submit("accept", expected);
    // While this tap owns the operation, the recovery pass leaves its
    // refusal to the tap (surfaceRefusedStarts). A refusal the tap
    // acknowledged stays owned: a pass that listed the row before the
    // acknowledge may reach it only after this tap has moved on.
    startsInFlight.add(intent.operationId);
    let handled = false;
    try {
      // A pending or rejected delivery has no receipt to read yet. When the
      // accept callable returned the inline delivery outcome, use it without
      // a second server read; otherwise fall back to reading the receipt doc.
      const delivered = await delivery;
      if (delivered.state !== "accepted") {
        recordPerf("timer-start", performance.now() - started, { state: delivered.state });
        return;
      }
      const { outcome } = delivered;
      let receipt;
      if (outcome !== undefined) {
        const parsed = startReceiptFromResponse(outcome.response);
        receipt =
          parsed.kind === "started" && outcome.status !== "synced"
            ? { kind: "unknown" as const }
            : parsed;
      } else {
        receipt = await readStartReceipt(uid, intent.operationId);
      }
      recordPerf("timer-start", performance.now() - started, {
        inline: outcome !== undefined,
        outcome: receipt.kind === "missing" ? "unknown" : receipt.kind,
      });
      if (receipt.kind !== "refused") return;
      // Nothing started remotely and the receipt says so, so there is no
      // remote outcome to check: settle the refused row instead of leaving it
      // in the recovery list.
      const { timerAcknowledge } = await import("./functions.ts");
      await timerAcknowledge({ operationId: intent.operationId, remoteChecked: true });
      handled = true;
      if (receipt.current === null) {
        if (expected === null)
          throw new Error("Threeggle refused a start that matched its idle state.");
        expected = null;
        continue;
      }
      if (!input.confirmSwitch(receipt.current.description)) return;
      expected = { key: receipt.current.key, version: receipt.current.version };
    } finally {
      if (!handled) startsInFlight.delete(intent.operationId);
    }
  }
}
