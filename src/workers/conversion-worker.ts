import { Worker, createIORedisClient, type Job } from "bullmq";
import Redis from "ioredis";

import { closeEngineChildPool, warmEngineChildPool } from "@/engine/isolated";
import { positiveIntegerEnv, requiredEnv } from "@/lib/env";
import { withDeadline } from "@/lib/deadline";
import { logFailure } from "@/lib/safe-log";
import {
  conversionAttemptTimeoutMs,
  processConversion,
  reconcileExpiredConversionClaims,
  recoverOrphanedQueuedConversions,
  recoverQueuedConversion,
} from "@/server/conversions";
import { advanceMarketplaceLoteAfter } from "@/server/marketplace/combine";
import {
  CONVERSION_JOB_NAME,
  CONVERSION_QUEUE_NAME,
  type ConversionJobData,
} from "@/server/queue/conversion-queue";
import { publishPendingConversionJobs } from "@/server/queue/outbox";
import { consumerRedisOptions } from "@/server/redis-options";

import { startPeriodic } from "./periodic";
import { requestWebhookCycle } from "./webhook-worker";

export type RunningConversionWorker = {
  worker: Worker<ConversionJobData>;
  /** When the consumer last took or settled a job (or started). */
  lastActivityAt(): number;
  /** Connection state for the watchdog report. */
  connectionStatus(): string;
  close(): Promise<void>;
};

const MAX_CONVERSION_CONCURRENCY = 4;
/** The attempt settles itself at its deadline; this only frees the slot if it cannot. */
const SETTLE_GRACE_MS = 45_000;
const PUBLISH_INTERVAL_MS = 5_000;
const ORPHAN_INTERVAL_MS = 30_000;

/** BullMQ slots, and by default the number of resident engine children. */
function conversionConcurrency() {
  return Math.min(MAX_CONVERSION_CONCURRENCY, Math.max(1, positiveIntegerEnv("UNO_CONVERSION_CONCURRENCY", 1)));
}

export function startConversionWorker(): RunningConversionWorker {
  const redis = new Redis(requiredEnv("REDIS_URL"), consumerRedisOptions());
  redis.on("error", (error) => logFailure("redis.consumer.error", error));
  let lastActivityAt = Date.now();
  const touch = () => { lastActivityAt = Date.now(); };
  const worker = new Worker<ConversionJobData>(
    CONVERSION_QUEUE_NAME,
    async (job: Job<ConversionJobData>) => {
      if (job.name !== CONVERSION_JOB_NAME) return;
      await withDeadline(
        "conversion.job",
        conversionAttemptTimeoutMs() + SETTLE_GRACE_MS,
        () => processConversion(job.data.conversionId),
      );
    },
    {
      connection: createIORedisClient(redis),
      concurrency: conversionConcurrency(),
      lockDuration: 120_000,
      maxStalledCount: 2,
      removeOnComplete: { age: 86_400, count: 5_000 },
      removeOnFail: { age: 604_800, count: 5_000 },
    },
  );
  // A settled job wrote `conversion.completed` or `conversion.failed` to the
  // outbox; deliver the webhooks now instead of on the next 5 s tick. Likewise
  // the last order of a marketplace lote assembles its PDF at once (the batch
  // tick stays as the safety net; a lote not yet terminal is left untouched).
  const advanceLote = (conversionId: string | undefined) => {
    if (conversionId) {
      void advanceMarketplaceLoteAfter(conversionId).catch((error) => logFailure("marketplace.advance_failed", error));
    }
  };
  worker.on("active", touch);
  worker.on("completed", (job) => {
    touch();
    requestWebhookCycle();
    advanceLote(job.data.conversionId);
  });
  worker.on("failed", (job) => {
    touch();
    requestWebhookCycle();
    advanceLote(job?.data.conversionId);
    if (job?.data.conversionId) {
      void recoverQueuedConversion(job.data.conversionId, job.id ?? "unknown")
        .catch((error) => logFailure("conversion.recovery_failed", error));
      expired.run();
    }
  });
  worker.on("error", (error) => logFailure("queue.consumer.error", error));
  // Boot the resident engine children now so the first job does not pay for it.
  void warmEngineChildPool().catch((error) => logFailure("engine.warm_failed", error));

  const publisher = startPeriodic("outbox.publish", PUBLISH_INTERVAL_MS, () => publishPendingConversionJobs({ limit: 50 }));
  const expired = startPeriodic("conversion.expired_claims", PUBLISH_INTERVAL_MS, () => reconcileExpiredConversionClaims());
  const orphans = startPeriodic("conversion.orphans", ORPHAN_INTERVAL_MS, () => recoverOrphanedQueuedConversions());

  return {
    worker,
    lastActivityAt: () => lastActivityAt,
    connectionStatus: () => redis.status,
    async close() {
      publisher.stop();
      expired.stop();
      orphans.stop();
      await worker.close();
      await closeEngineChildPool();
      redis.disconnect(false);
    },
  };
}
