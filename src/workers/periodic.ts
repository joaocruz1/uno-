import { logFailure } from "@/lib/safe-log";

export type PeriodicTask = {
  /** Runs now, unless the previous run is still going. */
  run(): void;
  stop(): void;
};

/** Repeats `work` without ever overlapping itself and without hiding its failures. */
export function startPeriodic(name: string, intervalMs: number, work: () => Promise<unknown>): PeriodicTask {
  let running = false;
  let stopped = false;
  const run = () => {
    if (running || stopped) return;
    running = true;
    void Promise.resolve().then(work)
      .catch((error) => logFailure("maintenance.failed", error, { task: name }))
      .finally(() => { running = false; });
  };
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return {
    run,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
