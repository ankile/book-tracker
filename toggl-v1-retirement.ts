// Decides whether the legacy (v1) Toggl timer functions can be deleted:
// toggl-start, toggl-stop, toggl-clearstopping and the toggl-syncqueue
// trigger. Only stored v1 state can still route through them, because the
// client sends every new timer through the v2 callables while
// configuration/timeTracking keeps timerWriteVersion 2 (the release
// runbook forbids resetting it). toggl-v1-audit.ts feeds this from a
// read-only scan.
import { wireRecord } from './shared/time-tracking-api.ts';

export interface StoredDoc {
  path: string;
  data: Record<string, unknown>;
}

export interface V1Finding {
  cls:
    | 'v1.active-timer'
    | 'v1.lifecycle-active'
    | 'v1.queue-unresolved'
    | 'v1.lifecycle-idle';
  path: string;
  detail: string;
}

const UNRESOLVED_QUEUE = ['pending', 'processing', 'error', 'outcome-unknown'];

// Blocking findings are state only a v1 function can finish. An idle v1
// lifecycle blocks nothing, but the rules still let a pre-v2 cached client
// start a v1 local timer on it, so it is reported as residual exposure.
export function auditTogglV1(
  books: StoredDoc[],
  lifecycles: StoredDoc[],
  queueRows: StoredDoc[],
): { findings: V1Finding[]; safe: boolean } {
  const findings: V1Finding[] = [];
  for (const book of books) {
    const timer = book.data.activeTimer;
    if (timer === undefined || timer === null) continue;
    if (wireRecord(timer) && timer.version === 2) continue;
    findings.push({ cls: 'v1.active-timer', path: book.path, detail: JSON.stringify(timer) });
  }
  for (const lifecycle of lifecycles) {
    if (lifecycle.data.version === 2) continue;
    const state = String(lifecycle.data.state);
    findings.push({
      cls: state === 'idle' ? 'v1.lifecycle-idle' : 'v1.lifecycle-active',
      path: lifecycle.path,
      detail: state,
    });
  }
  for (const row of queueRows) {
    if (row.data.legacyResolution !== undefined) continue;
    if (!UNRESOLVED_QUEUE.includes(String(row.data.status))) continue;
    findings.push({
      cls: 'v1.queue-unresolved',
      path: row.path,
      detail: `${String(row.data.type)}/${String(row.data.status)}`,
    });
  }
  findings.sort((a, b) => a.path.localeCompare(b.path));
  return { findings, safe: findings.every((f) => f.cls === 'v1.lifecycle-idle') };
}
