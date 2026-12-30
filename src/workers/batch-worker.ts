import {
  cleanupExpiredBatchStagingObjects,
  cleanupExpiredBatchUploadSessions,
  finalizePreparingBatchUploads,
} from "@/server/batch-uploads";
import { processPendingBatchArchives } from "@/server/batches/archive";
import { reconcilePendingBatches } from "@/server/batches";
import { cleanupExpiredApiPreparations } from "@/server/api-ingestion";
import { logFailure } from "@/lib/safe-log";
import { processPendingMarketplaceCombines } from "@/server/marketplace/combine";

export type RunningBatchWorker = { close(): Promise<void> };

export function startBatchWorker(): RunningBatchWorker {
  let running = false;
  let stopped = false;

  // Steps are independent: one that keeps failing must not stop lotes from
  // being packaged. Durable database state is retried on the next tick.
  const step = async (name: string, work: () => Promise<unknown>) => {
    if (stopped) return;
    try {
      await work();
    } catch (error) {
      logFailure("batch.maintenance_failed", error, { step: name });
    }
  };

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await step("finalize_uploads", () => finalizePreparingBatchUploads());
      await step("expire_sessions", () => cleanupExpiredBatchUploadSessions());
      await step("expire_staging", () => cleanupExpiredBatchStagingObjects());
      await step("expire_api_uploads", () => cleanupExpiredApiPreparations());
      await step("reconcile", () => reconcilePendingBatches());
      await step("archives", () => processPendingBatchArchives());
      await step("marketplace", () => processPendingMarketplaceCombines());
    } finally {
      running = false;
    }
  };

  const maintenance = setInterval(() => { void tick(); }, 5_000);
  maintenance.unref();
  void tick();

  return {
    async close() {
      stopped = true;
      clearInterval(maintenance);
      while (running) await new Promise((resolve) => setTimeout(resolve, 25));
    },
  };
}
