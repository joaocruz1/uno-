import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { describeError, logFailure, resetFailureLog } from "@/lib/safe-log";
import type { QueueSnapshot } from "@/server/queue/health";
import { startPeriodic } from "@/workers/periodic";
import { closeAll } from "@/workers/shutdown";
import { createWatchdog, workerStallMs, type WatchdogDependencies } from "@/workers/watchdog";

const MINUTE = 60_000;
const never = () => new Promise<never>(() => undefined);
const snapshot = (oldestQueuedMs: number | null): QueueSnapshot => ({ queued: 8, processing: 0, unpublished: 0, oldestQueuedMs, lastCompletedAt: null });

let written: string[];
beforeEach(() => {
  resetFailureLog();
  written = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { written.push(line); });
  vi.spyOn(console, "error").mockImplementation((line: string) => { written.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function watched(overrides: Partial<WatchdogDependencies> = {}) {
  let now = 0;
  const onStall = vi.fn();
  const watchdog = createWatchdog({
    stallMs: 6 * MINUTE,
    lastActivityAt: () => 0,
    connectionStatus: () => "ready",
    readQueue: async () => snapshot(now),
    readBroker: async () => ({ waiting: 8, active: 0, delayed: 0 }),
    now: () => now,
    onStall,
    ...overrides,
  });
  return { watchdog, onStall, at: (ms: number) => { now = ms; } };
}

describe("worker watchdog", () => {
  it("ends the worker once when conversions wait and nothing is taken, saying why", async () => {
    const { watchdog, onStall, at } = watched();
    at(5 * MINUTE);
    await watchdog.check();
    expect(onStall).not.toHaveBeenCalled();
    at(6 * MINUTE);
    await watchdog.check();
    await watchdog.check();
    expect(onStall).toHaveBeenCalledExactlyOnceWith("queue_not_consumed");
    expect(JSON.parse(written.at(-1)!)).toMatchObject({
      event: "worker.stalled", reason: "queue_not_consumed", connection: "ready", queued: 8, oldestQueuedSeconds: 360, idleSeconds: 360, brokerWaiting: 8,
    });
  });

  it("still ends the worker when the broker does not answer the report", async () => {
    vi.useFakeTimers();
    try {
      const { watchdog, onStall, at } = watched({ readBroker: never });
      at(10 * MINUTE);
      const checking = watchdog.check();
      await vi.advanceTimersByTimeAsync(6_000);
      await checking;
      expect(onStall).toHaveBeenCalledOnce();
      expect(JSON.parse(written.at(-1)!)).toMatchObject({ brokerReadable: false });
    } finally { vi.useRealTimers(); }
  });

  it("leaves an idle queue and a busy worker alone", async () => {
    const idle = watched({ readQueue: async () => snapshot(null) });
    idle.at(600 * MINUTE);
    await idle.watchdog.check();
    expect(idle.onStall).not.toHaveBeenCalled();

    const busy = watched({ readQueue: async () => snapshot(60 * MINUTE), lastActivityAt: () => 58 * MINUTE });
    busy.at(60 * MINUTE);
    await busy.watchdog.check();
    expect(busy.onStall).not.toHaveBeenCalled();
  });

  it("ends the worker when it cannot read the queue for twice the limit", async () => {
    const blind = watched({ readQueue: async () => { throw new Error("down"); } });
    blind.at(11 * MINUTE);
    await blind.watchdog.check();
    expect(blind.onStall).not.toHaveBeenCalled();
    blind.at(12 * MINUTE);
    await blind.watchdog.check();
    expect(blind.onStall).toHaveBeenCalledExactlyOnceWith("queue_state_unreadable");
  });

  it("never waits less than one full attempt", () => {
    vi.stubEnv("UNO_WORKER_STALL_MS", "1000");
    vi.stubEnv("UNO_CONVERSION_JOB_TIMEOUT_MS", "240000");
    expect(workerStallMs()).toBe(300_000);
  });
});

describe("shutdown and maintenance", () => {
  it("does not wait forever for a part that never closes", async () => {
    const database = vi.fn(async () => undefined);
    const started = Date.now();
    await closeAll([{ name: "conversions", close: never }], [{ name: "database", close: database }], 100);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(written.some((line) => line.includes("worker.shutdown_incomplete"))).toBe(true);
  });

  it("does not overlap a slow run and keeps going after a failure", async () => {
    let finish!: () => void;
    const work = vi.fn(() => new Promise<void>((_, reject) => { finish = () => reject(new Error("synthetic")); }));
    const task = startPeriodic("synthetic", 5, work);
    await vi.waitFor(() => expect(work).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(work).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(2));
    task.stop();
    expect(written.some((line) => line.includes("\"task\":\"synthetic\""))).toBe(true);
  });
});

describe("failure log", () => {
  it("writes the class and code of an error, never its message, stack or parameters", () => {
    const secret = Object.assign(new Error("connect redis://default:s3cr3t@host failed for Maria da Silva"), {
      code: "ECONNREFUSED", query: "select 'Maria'", cause: Object.assign(new Error("s3cr3t"), { code: "57P01" }),
    });
    logFailure("redis.consumer.error", secret);
    expect(JSON.parse(written[0]!)).toEqual({ event: "redis.consumer.error", error: "Error", code: "ECONNREFUSED", cause: "57P01" });
    expect(written.join()).not.toMatch(/s3cr3t|Maria|redis:/);
    expect(describeError({ name: "has spaces and data", code: { nested: true } })).toEqual({ error: "unknown" });
  });

  it("groups a repeated failure and reports how many were held back", () => {
    const error = new Error("synthetic");
    for (let second = 0; second < 60; second += 1) logFailure("redis.consumer.error", error, {}, second * 1_000);
    expect(written).toHaveLength(1);
    logFailure("redis.consumer.error", error, {}, 61_000);
    expect(JSON.parse(written[1]!)).toMatchObject({ repeated: 59 });
  });
});

describe("image entry point", () => {
  const script = fileURLToPath(new URL("../scripts/worker-entrypoint.sh", import.meta.url));

  async function run(body: string, options: { migrate?: string; signalAfterStart?: boolean; restartDelay?: string } = {}) {
    const directory = await mkdtemp(join(tmpdir(), "uno-entrypoint-"));
    try {
      const worker = join(directory, "worker.sh");
      const starts = join(directory, "starts");
      await writeFile(worker, `#!/bin/sh\necho x >> "${starts}"\ncount=$(wc -l < "${starts}" | tr -d ' ')\n${body}\n`);
      await writeFile(starts, "");
      await chmod(worker, 0o700);
      const child = spawn("sh", [script], {
        env: { ...process.env, UNO_WORKER_COMMAND: worker, UNO_MIGRATE_COMMAND: options.migrate ?? "true", UNO_WORKER_RESTART_DELAY_SECONDS: options.restartDelay ?? "0" },
        stdio: "ignore",
      });
      const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
      const count = async () => (await readFile(starts, "utf8")).split("\n").filter(Boolean).length;
      if (options.signalAfterStart) {
        await vi.waitFor(async () => expect(await count()).toBe(1), { timeout: 10_000 });
        await new Promise((resolve) => setTimeout(resolve, 200));
        child.kill("SIGTERM");
      }
      return { code: await exited, starts: await count() };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  it("starts the worker again after the watchdog code and keeps any other exit", async () => {
    expect(await run('[ "$count" -lt 3 ] && exit 75\nexit 1')).toEqual({ code: 1, starts: 3 });
  }, 20_000);

  it("does not start the worker when the migration fails", async () => {
    expect(await run("exit 0", { migrate: "false" })).toEqual({ code: 1, starts: 0 });
  }, 20_000);

  it("passes the stop signal on, waits for the worker and does not restart it", async () => {
    expect(await run("trap 'sleep 0.3; exit 75' TERM\nwhile :; do sleep 0.05; done", { signalAfterStart: true })).toEqual({ code: 75, starts: 1 });
  }, 20_000);

  it("does not start another worker when the stop signal arrives between two of them", async () => {
    expect(await run("exit 75", { signalAfterStart: true, restartDelay: "2" })).toEqual({ code: 143, starts: 1 });
  }, 20_000);
});
