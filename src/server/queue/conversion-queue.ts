import { Queue, createIORedisClient } from "bullmq";
import Redis from "ioredis";

import { requiredEnv } from "@/lib/env";
import { logFailure } from "@/lib/safe-log";
import { producerRedisOptions } from "@/server/redis-options";

export const CONVERSION_QUEUE_NAME = "uno-conversions";
export const CONVERSION_JOB_NAME = "convert";

export type ConversionJobData = { conversionId: string };

let producerRedis: Redis | undefined;
let conversionQueue: Queue<ConversionJobData> | undefined;

function producerConnection() {
  if (!producerRedis) {
    producerRedis = new Redis(requiredEnv("REDIS_URL"), producerRedisOptions());
    producerRedis.on("error", (error) => logFailure("redis.producer.error", error));
  }
  return createIORedisClient(producerRedis);
}

export function conversionJobId(conversionId: string, outboxEventId: string): string {
  return `conversion-${conversionId}-${outboxEventId}`.replace(/[^A-Za-z0-9_-]/g, "-");
}

export function getConversionQueue(): Queue<ConversionJobData> {
  if (!conversionQueue) {
    conversionQueue = new Queue<ConversionJobData>(CONVERSION_QUEUE_NAME, {
      connection: producerConnection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 2_000 },
        removeOnComplete: { age: 86_400, count: 5_000 },
        removeOnFail: { age: 604_800, count: 5_000 },
      },
    });
    conversionQueue.on("error", (error) => logFailure("queue.producer.error", error));
  }
  return conversionQueue;
}

/** States in which BullMQ will still hand the job to a worker by itself. */
const LIVE_JOB_STATES: ReadonlySet<string> = new Set(["waiting", "active", "delayed", "prioritized", "waiting-children"]);

/** Whether the job published for this outbox event is still going to run. */
export async function hasLiveConversionJob(conversionId: string, outboxEventId: string): Promise<boolean> {
  const state = await getConversionQueue().getJobState(conversionJobId(conversionId, outboxEventId));
  return LIVE_JOB_STATES.has(state);
}

export async function enqueueConversion(conversionId: string, outboxEventId: string): Promise<void> {
  const queue = getConversionQueue();
  const jobId = conversionJobId(conversionId, outboxEventId);
  const existing = await queue.getJob(jobId);
  if (existing) return;
  await queue.add(CONVERSION_JOB_NAME, { conversionId }, { jobId });
}

export async function closeConversionQueue(): Promise<void> {
  await conversionQueue?.close();
  conversionQueue = undefined;
  producerRedis?.disconnect(false);
  producerRedis = undefined;
}
