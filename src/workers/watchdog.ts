import { withDeadline } from "@/lib/deadline";
import { positiveIntegerEnv } from "@/lib/env";
import { logEvent, logFailure } from "@/lib/safe-log";
import { conversionAttemptTimeoutMs } from "@/server/conversions/processor";
import { getConversionQueue } from "@/server/queue/conversion-queue";
import { readQueueSnapshot, type QueueSnapshot } from "@/server/queue/health";

import { startPeriodic } from "./periodic";

/** EX_TEMPFAIL: the image entry point restarts the worker on this code. */
export const WATCHDOG_EXIT_CODE = 75;

const DEFAULT_STALL_MS = 6 * 60_000;
const CHECK_INTERVAL_MS = 30_000;
const CHECK_TIMEOUT_MS = 20_000;
const BROKER_REPORT_TIMEOUT_MS = 5_000;

export type StallReason = "queue_not_consumed" | "queue_state_unreadable";

/** Never shorter than one full attempt: a slow job is not a stopped worker. */
export function workerStallMs(): number {
  return Math.max(positiveIntegerEnv("UNO_WORKER_STALL_MS", DEFAULT_STALL_MS), conversionAttemptTimeoutMs() + 60_000);
}

export type WatchdogDependencies = {
  stallMs: number;
  /** When the consumer last took or settled a job. */
  lastActivityAt(): number;
  connectionStatus(): string;
  readQueue(): Promise<QueueSnapshot>;
  /** Job counters kept by the broker, for the report only. */
  readBroker(): Promise<Record<string, number>>;
  now(): number;
  onStall(reason: StallReason): void;
};

export type Watchdog = { check(): Promise<void> };

export function createWatchdog(dependencies: WatchdogDependencies): Watchdog {
  let lastReadAt = dependencies.now();
  let fired = false;

  const fire = async (reason: StallReason, fields: Record<string, string | number | null>) => {
    if (fired) return;
    fired = true;
    let broker: Record<string, number> | undefined;
    try {
      broker = await withDeadline("watchdog.broker", BROKER_REPORT_TIMEOUT_MS, () => dependencies.readBroker());
    } catch (error) {
      logFailure("worker.broker_unreadable", error);
    }
    logEvent("worker.stalled", {
      reason,
      connection: dependencies.connectionStatus(),
      idleSeconds: Math.round((dependencies.now() - dependencies.lastActivityAt()) / 1_000),
      ...fields,
      brokerReadable: broker !== undefined,
      ...(broker ? { brokerWaiting: broker.waiting ?? 0, brokerActive: broker.active ?? 0, brokerDelayed: broker.delayed ?? 0 } : {}),
    });
    dependencies.onStall(reason);
  };

  return {
    async check() {
      let snapshot: QueueSnapshot;
      try {
        snapshot = await withDeadline("watchdog.queue", CHECK_TIMEOUT_MS, () => dependencies.readQueue());
        lastReadAt = dependencies.now();
      } catch (error) {
        logFailure("worker.watchdog_read_failed", error);
        if (dependencies.now() - lastReadAt >= 2 * dependencies.stallMs) await fire("queue_state_unreadable", {});
        return;
      }
      const waiting = snapshot.oldestQueuedMs !== null && snapshot.oldestQueuedMs >= dependencies.stallMs;
      const idle = dependencies.now() - dependencies.lastActivityAt() >= dependencies.stallMs;
      if (!waiting || !idle) return;
      await fire("queue_not_consumed", {
        oldestQueuedSeconds: Math.round((snapshot.oldestQueuedMs ?? 0) / 1_000),
        queued: snapshot.queued,
        processing: snapshot.processing,
        unpublished: snapshot.unpublished,
        lastCompletedAt: snapshot.lastCompletedAt?.toISOString() ?? null,
      });
    },
  };
}

export function startWatchdog(
  consumer: { lastActivityAt(): number; connectionStatus(): string },
  onStall: (reason: StallReason) => void,
): { stop(): void } {
  const watchdog = createWatchdog({
    stallMs: workerStallMs(),
    lastActivityAt: consumer.lastActivityAt,
    connectionStatus: consumer.connectionStatus,
    readQueue: () => readQueueSnapshot(),
    readBroker: () => getConversionQueue().getJobCounts("waiting", "active", "delayed"),
    now: Date.now,
    onStall,
  });
  return startPeriodic("worker.watchdog", CHECK_INTERVAL_MS, () => watchdog.check());
}
