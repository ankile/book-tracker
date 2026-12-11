// The literals the firestore.rules togglQueueRowsAvailable gate mirrors
// (pinned by tests/toggl.test.ts). The legacy togglQueue sync trigger that
// counted rows in users/{uid}/functionQuotas/togglQueueRows is retired with
// the other v1 timer functions, so nothing moves that counter any more and
// the gate only ever sees an expired window. These constants stay until
// the rules drop the gate and the v1 togglQueue create rule with it.
export const TOGGL_QUEUE_ROW_LIMIT = 60;
export const TOGGL_QUEUE_WINDOW_MS = 60 * 60 * 1000;
