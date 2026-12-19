import { logger } from "firebase-functions";

let instanceCold = true;

// Returns true once per Cloud Functions container instance, so production
// logs can separate cold-start latency from warm request latency.
export function takeColdStart(): boolean {
  const cold = instanceCold;
  instanceCold = false;
  return cold;
}

// Wall-clock phases of one timer request, logged as a single line so the
// start/stop critical path can be read from production logs. Durations and
// bounded labels only: never descriptions, tokens or remote titles.
// `phases` are consecutive and sum to about totalMs. `spans` time work that
// runs concurrently inside one phase, so they overlap each other and the
// phase that contains them.
export function phaseTimer(event: string) {
  const coldStart = takeColdStart();
  const started = Date.now();
  let last = started;
  const phases: Record<string, number> = {};
  const spans: Record<string, number> = {};
  return {
    mark(name: string): void {
      const now = Date.now();
      phases[name] = (phases[name] ?? 0) + now - last;
      last = now;
    },
    async span<T>(name: string, work: Promise<T>): Promise<T> {
      const begun = Date.now();
      const value = await work;
      spans[name] = Date.now() - begun;
      return value;
    },
    log(fields: Record<string, string | number | boolean | null>): void {
      logger.info(event, {
        ...fields,
        coldStart,
        phases,
        ...(Object.keys(spans).length ? { spans } : {}),
        totalMs: Date.now() - started,
      });
    },
  };
}
