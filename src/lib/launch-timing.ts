// Launch and resume timings for measuring the installed app on the device
// (Safari Web Inspector attached to the home-screen app): User Timing marks
// show up in its timeline, and window.bookTrackerDiagnostics.launch()
// returns them as JSON once the signed-in app has loaded. Local only, like
// the subscription diagnostics: nothing here is uploaded or persisted, and
// no identifiers or data are recorded.
export type LaunchMark =
  | 'module-start'
  | 'shell'
  | 'auth-first'
  | 'books-first'
  | 'books-server';

const PREFIX = 'book-tracker:';
const marked = new Set<LaunchMark>();

// Each mark is recorded once per page load: the first occurrence is the
// launch figure, later ones are ordinary operation.
export function markLaunch(name: LaunchMark, detail?: Record<string, boolean | string>): void {
  if (marked.has(name)) return;
  marked.add(name);
  performance.mark(`${PREFIX}${name}`, { detail });
}

export interface ResumeSample {
  // How long the app was hidden before this return to the foreground.
  hiddenMs: number;
  // From becoming visible to the server confirming a snapshot over the live
  // channel; null while still waiting.
  serverMs: number | null;
  outcome: 'pending' | 'server' | 'failed';
  code?: string;
}

const MAX_RESUMES = 20;
const resumes: ResumeSample[] = [];

export function recordResume(sample: ResumeSample): ResumeSample {
  if (resumes.length === MAX_RESUMES) resumes.shift();
  resumes.push(sample);
  return sample;
}

// Feeds document.visibilityState changes; for each return to the foreground
// after at least minHiddenMs in the background, runs probe and records how
// long it took to settle. Every measured resume gets its own sample, so a
// probe that never settles (a stalled channel) stays visible as 'pending'
// without hiding later resumes.
export function createResumeMonitor(
  probe: () => Promise<void>,
  now: () => number,
  minHiddenMs: number,
): (visibility: DocumentVisibilityState) => void {
  let hiddenAt: number | undefined;
  return (visibility) => {
    if (visibility === 'hidden') {
      hiddenAt ??= now();
      return;
    }
    if (hiddenAt === undefined) return;
    const visibleAt = now();
    const hiddenMs = visibleAt - hiddenAt;
    hiddenAt = undefined;
    if (hiddenMs < minHiddenMs) return;
    const sample = recordResume({ hiddenMs: Math.round(hiddenMs), serverMs: null, outcome: 'pending' });
    probe().then(
      () => {
        sample.outcome = 'server';
        sample.serverMs = Math.round(now() - visibleAt);
      },
      (error: unknown) => {
        sample.outcome = 'failed';
        sample.serverMs = Math.round(now() - visibleAt);
        const code = (error as { code?: unknown } | null)?.code;
        sample.code = typeof code === 'string' ? code : 'unknown';
      },
    );
  };
}

export interface PerfEvent {
  name: string;
  ms?: number;
  detail?: Record<string, boolean | number | string>;
  at: number;
}

const MAX_PERF_EVENTS = 60;
const perfEvents: PerfEvent[] = [];

export function recordPerf(
  name: string,
  ms?: number,
  detail?: Record<string, boolean | number | string>,
): void {
  if (perfEvents.length >= MAX_PERF_EVENTS) perfEvents.shift();
  const entry: PerfEvent = { name, at: Math.round(performance.now()) };
  if (ms !== undefined) entry.ms = Math.round(ms);
  if (detail !== undefined) entry.detail = detail;
  perfEvents.push(entry);
}

let storagePersisted: boolean | 'unsupported' | undefined;
export function recordStoragePersisted(value: boolean | 'unsupported'): void {
  storagePersisted = value;
}

export function launchReport() {
  return {
    version: 1,
    standalone: (navigator as Navigator & { standalone?: boolean }).standalone === true,
    marks: performance
      .getEntriesByType('mark')
      .filter((entry) => entry.name.startsWith(PREFIX))
      .map((entry) => ({
        name: entry.name.slice(PREFIX.length),
        at: Math.round(entry.startTime),
        ...((entry as PerformanceMark).detail ? { detail: (entry as PerformanceMark).detail } : {}),
      })),
    resumes: resumes.map((sample) => ({ ...sample })),
    events: perfEvents.map((event) => ({ ...event })),
    storagePersisted: storagePersisted ?? 'not requested',
  };
}

markLaunch('module-start');
