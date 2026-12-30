import { sql } from "drizzle-orm";

import { getDb, type UnoDatabase } from "@/db";
import { withDeadline } from "@/lib/deadline";
import { logFailure } from "@/lib/safe-log";

/** Installation-wide figures: no organization, identifier or customer data. */
export type QueueSnapshot = {
  queued: number;
  processing: number;
  unpublished: number;
  /** How long the oldest conversion a worker could take has been waiting. */
  oldestQueuedMs: number | null;
  lastCompletedAt: Date | null;
};

export type QueueStatus = "ok" | "delayed" | "stalled" | "unknown";
export type PublicQueueHealth = { status: QueueStatus; oldestQueuedSeconds: number | null; lastCompletedAt: string | null };

const DELAYED_AFTER_MS = 5 * 60_000;
const READ_TIMEOUT_MS = 3_000;
const REUSE_MS = 10_000;

/**
 * `updated_at` of a queued conversion is the moment it (re)entered the queue.
 * Rows no worker can claim are left out, so they cannot look like a stall.
 */
export async function readQueueSnapshot(database: Pick<UnoDatabase, "execute"> = getDb()): Promise<QueueSnapshot> {
  const result = await database.execute<Record<string, string | number | null>>(sql`
    select
      (select count(*) from conversions where status = 'queued') as queued,
      (select count(*) from conversions where status = 'processing') as processing,
      (select count(*) from outbox_events where type = 'conversion.queued' and status <> 'PUBLISHED') as unpublished,
      (select extract(epoch from now() - min(updated_at)) * 1000 from conversions
        where status = 'queued' and attempts < max_attempts and input_sha256 is not null) as oldest_queued_ms,
      (select extract(epoch from max(completed_at)) * 1000 from conversions) as last_completed_ms
  `);
  const row = result.rows[0] ?? {};
  return {
    queued: Number(row.queued ?? 0),
    processing: Number(row.processing ?? 0),
    unpublished: Number(row.unpublished ?? 0),
    oldestQueuedMs: row.oldest_queued_ms == null ? null : Math.max(0, Math.round(Number(row.oldest_queued_ms))),
    lastCompletedAt: row.last_completed_ms == null ? null : new Date(Number(row.last_completed_ms)),
  };
}

export function queueStatus(snapshot: Pick<QueueSnapshot, "oldestQueuedMs" | "lastCompletedAt">, now: Date): Exclude<QueueStatus, "unknown"> {
  if (snapshot.oldestQueuedMs === null || snapshot.oldestQueuedMs < DELAYED_AFTER_MS) return "ok";
  const completedRecently = snapshot.lastCompletedAt !== null && now.getTime() - snapshot.lastCompletedAt.getTime() < DELAYED_AFTER_MS;
  return completedRecently ? "delayed" : "stalled";
}

export async function readPublicQueueHealth(
  read: () => Promise<QueueSnapshot> = readQueueSnapshot,
  now: () => Date = () => new Date(),
  timeoutMs = READ_TIMEOUT_MS,
): Promise<PublicQueueHealth> {
  try {
    const snapshot = await withDeadline("health.queue", timeoutMs, async () => read());
    return {
      status: queueStatus(snapshot, now()),
      oldestQueuedSeconds: snapshot.oldestQueuedMs === null ? null : Math.round(snapshot.oldestQueuedMs / 1_000),
      lastCompletedAt: snapshot.lastCompletedAt?.toISOString() ?? null,
    };
  } catch (error) {
    logFailure("health.queue_unavailable", error);
    return { status: "unknown", oldestQueuedSeconds: null, lastCompletedAt: null };
  }
}

let cached: { at: number; value: Promise<PublicQueueHealth> } | undefined;

/** The route is public: concurrent and repeated calls share one read. */
export function cachedPublicQueueHealth(): Promise<PublicQueueHealth> {
  const now = Date.now();
  if (!cached || now - cached.at >= REUSE_MS) cached = { at: now, value: readPublicQueueHealth() };
  return cached.value;
}
