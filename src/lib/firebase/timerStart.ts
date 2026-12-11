import { FirebaseError } from "firebase/app";
import type { Connection } from "../../../shared/timeTracking.ts";
import { timerAcknowledge } from "./functions.ts";
import {
  inspectResult,
  newTimerIntent,
  pendingOperation,
  refusedStart,
  startsInFlight,
  submitTimerOperation,
} from "./timeTracking.ts";
import { timerContextForStart } from "./timerWarmup.ts";
import { addError } from "../stores/errors.ts";

// Context failures that say nothing about the running activity: no route to
// the server (the SDK reports a failed fetch as internal), the client
// deadline, a server-side throw (Threeggle down or timing out), or the
// platform's 429 when every one of the callable's instances is busy (the SDK
// maps it to resource-exhausted; the context callable keeps no quota of its
// own). The start then takes the path an offline tap takes: a local timer
// whose interval is exported on stop.
const UNREACHABLE = [
  "functions/unavailable",
  "functions/deadline-exceeded",
  "functions/internal",
  "functions/resource-exhausted",
];
function unreachable(error: unknown): boolean {
  return error instanceof FirebaseError && UNREACHABLE.includes(error.code);
}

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
    data = await timerContextForStart();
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
    const { intent, delivery } = await submit("accept", expected);
    // While this tap owns the operation, the recovery pass leaves its
    // refusal to the tap (surfaceRefusedStarts). A refusal the tap
    // acknowledged stays owned: a pass that listed the row before the
    // acknowledge may reach it only after this tap has moved on.
    startsInFlight.add(intent.operationId);
    let handled = false;
    try {
      // A pending or rejected delivery has no receipt to read yet. A refusal
      // that lands later, and a receipt that cannot be read now, are surfaced
      // by the recovery pass.
      if ((await delivery) !== "accepted") return;
      const refused = await refusedStart(uid, intent.operationId);
      if (refused === null || refused === "unknown") return;
      // Nothing started remotely and the receipt says so, so there is no
      // remote outcome to check: settle the refused row instead of leaving it
      // in the recovery list.
      await timerAcknowledge({ operationId: intent.operationId, remoteChecked: true });
      handled = true;
      if (refused.current === null) {
        if (expected === null)
          throw new Error("Threeggle refused a start that matched its idle state.");
        expected = null;
        continue;
      }
      if (!input.confirmSwitch(refused.current.description)) return;
      expected = { key: refused.current.key, version: refused.current.version };
    } finally {
      if (!handled) startsInFlight.delete(intent.operationId);
    }
  }
}
