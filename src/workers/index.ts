import { closeDb } from "@/db";
import { logFailure } from "@/lib/safe-log";
import { closeConversionQueue } from "@/server/queue/conversion-queue";
import { publishPendingConversionJobs } from "@/server/queue/outbox";

import { startConversionWorker } from "./conversion-worker";
import { startBatchWorker } from "./batch-worker";
import { startBillingWorker } from "./billing-worker";
import { startRetentionWorker } from "./retention-worker";
import { closeAll } from "./shutdown";
import { startWatchdog, WATCHDOG_EXIT_CODE } from "./watchdog";
import { startWebhookWorker } from "./webhook-worker";

const SHUTDOWN_TIMEOUT_MS = 25_000;
/** A stalled worker has nothing worth waiting for beyond a webhook in flight. */
const STALL_SHUTDOWN_TIMEOUT_MS = 10_000;

const running = startConversionWorker();
const batches = startBatchWorker();
const billing = startBillingWorker();
const webhooks = startWebhookWorker();
const retention = startRetentionWorker();

let closing = false;
async function shutdown(exitCode: number, timeoutMs: number) {
  if (closing) return;
  closing = true;
  watchdog.stop();
  await closeAll([
    { name: "batches", close: () => batches.close() },
    { name: "billing", close: () => billing.close() },
    { name: "webhooks", close: () => webhooks.close() },
    { name: "retention", close: () => retention.close() },
    { name: "conversions", close: () => running.close() },
  ], [
    { name: "queue", close: closeConversionQueue },
    { name: "database", close: closeDb },
  ], timeoutMs);
  process.exit(exitCode);
}

const watchdog = startWatchdog(running, () => { void shutdown(WATCHDOG_EXIT_CODE, STALL_SHUTDOWN_TIMEOUT_MS); });

process.once("SIGINT", () => { void shutdown(0, SHUTDOWN_TIMEOUT_MS); });
process.once("SIGTERM", () => { void shutdown(0, SHUTDOWN_TIMEOUT_MS); });

await publishPendingConversionJobs({ limit: 100 }).catch((error) => logFailure("outbox.publish_failed", error));
