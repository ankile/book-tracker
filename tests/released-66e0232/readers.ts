// How the released client bundle (master 66e0232) reads each timer
// document, with that release's own decoders: timeTracking.ts and
// time-tracking-api.ts here are byte-identical copies of its shared/
// (tests/released-client-compat.test.ts checks them against git).
//
// A device keeps running that bundle after a deploy until it takes a link
// navigation (src/lib/app-update.ts), so every document new server code or
// a new client writes must still pass these. A failure here is a released
// device whose reading list, stop form or Settings breaks.
import {
  decodeQueueV2,
  decodeTimerControls,
  decodeTimerIntent,
  decodeTimerInterval,
  decodeTimerV2,
} from "./timeTracking.ts";
import { decodeTimeTrackingResponse } from "./time-tracking-api.ts";

type Data = Record<string, unknown>;

// The collection a document path names, or null for one the released
// client never reads.
function kind(path: string): string | null {
  if (path === "configuration/timeTracking") return "controls";
  const match = /^users\/[^/]+\/([^/]+)\/[^/]+$/.exec(path);
  return match ? match[1] : null;
}

export function readAsReleased(path: string, data: Data): void {
  switch (kind(path)) {
    case "controls":
      // watchTimerControls (src/lib/firebase/timeTracking.ts)
      decodeTimerControls(data);
      return;
    case "timeTrackingQueue":
      // waitForTimerStop, the Settings recovery list, recoverCompleted
      decodeQueueV2(data);
      return;
    case "timerOperations":
      // accepted(): only the intent
      decodeTimerIntent(data.intent);
      return;
    case "books": {
      // decoders.ts decodeBook: unknown book fields are ignored; a v2
      // activeTimer is decoded exactly. New code writes no v1 timer.
      const timer = data.activeTimer;
      if (timer === undefined || timer === null) return;
      if (typeof timer !== "object" || (timer as Data).version !== 2)
        throw new TypeError(`${path}: not a v2 timer`);
      decodeTimerV2(timer);
      return;
    }
    case "timeTrackingResults":
      // waitForTimerStop and the Settings review and reading lists
      if (data.interval !== undefined) decodeTimerInterval(data.interval);
      if (data.response !== undefined) decodeTimeTrackingResponse(data.response);
      if (data.readingPending === true && typeof data.description !== "string")
        throw new TypeError(`${path}: a pending reading without its title`);
      return;
    default:
      // timerLifecycle and everything else: never read by that client.
      return;
  }
}
