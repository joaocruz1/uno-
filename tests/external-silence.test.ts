import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Queue, Worker, createIORedisClient } from "bullmq";
import Redis from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createDatabasePool } from "@/db";
import { withDeadline } from "@/lib/deadline";
import { closeConversionQueue, enqueueConversion } from "@/server/queue/conversion-queue";
import { consumerRedisOptions } from "@/server/redis-options";
import { getStorage } from "@/server/storage";

/**
 * Every dependency can fail in the way that kept the worker still for 14 hours:
 * the connection stays open and nothing ever comes back.
 */
const listen = (server: Server) => new Promise<number>((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const redisServer = spawnSync("redis-server", ["--version"]).status === 0;
if (!redisServer && process.env.CI) throw new Error("redis-server is required in CI: the queue tests must not be skipped");

describe.skipIf(!redisServer)("queue consumer and producer over a bad Redis connection", () => {
  /** Shorter than production so the suite is quick; still above BullMQ's blocking read used here. */
  const SOCKET_TIMEOUT_MS = 3_000;
  let directory: string;
  let redisPort: number;
  let server: ChildProcess;
  let proxy: Server;
  let proxyPort: number;
  let mode: "open" | "mute" | "refuse";
  const links = new Set<{ client: Socket; mute: boolean }>();

  const start = async () => {
    server = spawn("redis-server", ["--port", String(redisPort), "--bind", "127.0.0.1", "--dir", directory, "--save", "", "--appendonly", "yes"], { stdio: "ignore" });
    const probe = new Redis(redisPort, "127.0.0.1", { maxRetriesPerRequest: null, retryStrategy: () => 50 });
    probe.on("error", () => undefined);
    await probe.ping();
    probe.disconnect();
  };
  const kill = () => new Promise<void>((resolve) => { server.once("exit", () => resolve()); server.kill("SIGKILL"); });
  /** Open connections stay open, but no byte passes any more in either direction. */
  const muteOpenConnections = () => { for (const link of links) link.mute = true; };

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "uno-redis-"));
    const reserve = createServer();
    redisPort = await listen(reserve);
    await new Promise((resolve) => reserve.close(resolve));
    await start();
    proxy = createServer((client) => {
      if (mode === "refuse") { client.resetAndDestroy(); return; }
      const link = { client, mute: mode === "mute" };
      links.add(link);
      client.on("error", () => undefined);
      client.on("close", () => links.delete(link));
      if (link.mute) { client.resume(); return; }
      const upstream = connect(redisPort, "127.0.0.1");
      upstream.on("error", () => client.destroy());
      client.on("data", (data) => { if (!link.mute) upstream.write(data); });
      upstream.on("data", (data) => { if (!link.mute) client.write(data); });
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => { if (!link.mute) client.destroy(); });
    });
    proxyPort = await listen(proxy);
  }, 30_000);

  beforeEach(() => { mode = "open"; });

  afterAll(async () => {
    for (const link of links) link.client.destroy();
    await new Promise((resolve) => proxy.close(resolve));
    await kill();
    await rm(directory, { recursive: true, force: true });
  });

  async function consumer(name: string) {
    const options = consumerRedisOptions();
    expect(options.socketTimeout).toBeGreaterThan(10_000);
    const connection = new Redis(proxyPort, "127.0.0.1", { ...options, socketTimeout: SOCKET_TIMEOUT_MS });
    connection.on("error", () => undefined);
    const taken: number[] = [];
    const worker = new Worker<{ n: number }>(name, async (job) => { taken.push(job.data.n); }, {
      connection: createIORedisClient(connection), concurrency: 1, lockDuration: 120_000, maxStalledCount: 2, drainDelay: 1,
    });
    worker.on("error", () => undefined);
    const direct = new Redis(redisPort, "127.0.0.1", { maxRetriesPerRequest: null });
    direct.on("error", () => undefined);
    const queue = new Queue<{ n: number }>(name, { connection: createIORedisClient(direct) });
    queue.on("error", () => undefined);
    await queue.add("convert", { n: 0 });
    await vi.waitFor(() => expect(taken).toEqual([0]), { timeout: 10_000 });
    return {
      queue,
      taken,
      async close() {
        await withDeadline("test.close", 2_000, () => worker.close(true)).catch(() => undefined);
        connection.disconnect(false);
        await withDeadline("test.close", 2_000, () => queue.close()).catch(() => undefined);
        direct.disconnect(false);
      },
    };
  }

  it("takes jobs again after its connections go silent while still open", async () => {
    const { queue, taken, close } = await consumer("silent");
    try {
      muteOpenConnections();
      await queue.add("convert", { n: 1 });
      await vi.waitFor(() => expect(taken).toEqual([0, 1]), { timeout: 20_000, interval: 100 });
    } finally { await close(); }
  }, 40_000);

  it("takes jobs again after reconnecting to an address that accepts and never answers", async () => {
    const { queue, taken, close } = await consumer("silent-reconnect");
    try {
      mode = "mute";
      for (const link of links) link.client.destroy();
      await sleep(2_000);
      mode = "open";
      await queue.add("convert", { n: 1 });
      await vi.waitFor(() => expect(taken).toEqual([0, 1]), { timeout: 20_000, interval: 100 });
    } finally { await close(); }
  }, 40_000);

  it("takes jobs again, once each, after Redis goes down and comes back", async () => {
    const { queue, taken, close } = await consumer("restart");
    try {
      await kill();
      await sleep(1_500);
      await start();
      await queue.add("convert", { n: 1 });
      await queue.add("convert", { n: 2 });
      await vi.waitFor(() => expect(taken).toEqual([0, 1, 2]), { timeout: 20_000, interval: 100 });
    } finally { await close(); }
  }, 40_000);

  it("rejects a publication instead of holding the HTTP request", async () => {
    mode = "mute";
    vi.stubEnv("REDIS_URL", `redis://127.0.0.1:${proxyPort}`);
    try {
      const started = Date.now();
      await expect(enqueueConversion("synthetic", "event")).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally { await withDeadline("test.close", 2_000, () => closeConversionQueue()).catch(() => undefined); }
  }, 40_000);
});

describe("database that stops answering", () => {
  const int32 = (value: number) => { const buffer = Buffer.alloc(4); buffer.writeInt32BE(value); return buffer; };
  const message = (type: string, body: Buffer) => Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);

  it("rejects the query, survives the lost connection and drops it from the pool", async () => {
    const sockets = new Set<Socket>();
    // Speaks just enough of the protocol to log in, then never answers a query.
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.once("data", () => {
        socket.write(Buffer.concat([message("R", int32(0)), message("Z", Buffer.from("I"))]));
        socket.on("data", () => undefined);
      });
    });
    const port = await listen(server);
    const pool = createDatabasePool(`postgresql://synthetic@127.0.0.1:${port}/synthetic`, 1, 200, 300);
    try {
      const client = await pool.connect();
      const started = Date.now();
      await expect(client.query("select 1")).rejects.toMatchObject({ code: "database_silent" });
      expect(Date.now() - started).toBeLessThan(5_000);
      client.release();
      await vi.waitFor(() => expect(pool.totalCount).toBe(0));
    } finally {
      for (const socket of sockets) socket.destroy();
      await pool.end();
      server.close();
    }
  }, 20_000);
});

describe("object storage that stops answering", () => {
  async function withStorage(respond: "never" | "half-body", check: () => Promise<void>) {
    const server = createHttpServer((_request, response) => {
      if (respond === "half-body") {
        response.writeHead(200, { "content-length": "100" });
        response.write("%PDF-");
      }
    });
    const port = await listen(server);
    vi.stubEnv("S3_ENDPOINT", `http://127.0.0.1:${port}`);
    vi.stubEnv("S3_REGION", "auto");
    vi.stubEnv("S3_BUCKET", "synthetic");
    vi.stubEnv("S3_ACCESS_KEY_ID", "synthetic");
    vi.stubEnv("S3_SECRET_ACCESS_KEY", "synthetic");
    vi.stubEnv("UNO_STORAGE_TIMEOUT_MS", "200");
    (globalThis as { __unoStorage?: { client?: unknown } }).__unoStorage!.client = undefined;
    try { await check(); } finally {
      (globalThis as { __unoStorage?: { client?: unknown } }).__unoStorage!.client = undefined;
      server.closeAllConnections();
      server.close();
    }
  }

  it("gives up on a read and on a write with no answer", async () => {
    await withStorage("never", async () => {
      await expect(getStorage().read("synthetic.pdf", 100)).rejects.toMatchObject({ code: "service_unavailable" });
      await expect(getStorage().putBytes("synthetic.pdf", Buffer.from("x"), "application/pdf", 10)).rejects.toMatchObject({ code: "service_unavailable" });
      await expect(getStorage().openReadStream("synthetic.pdf")).rejects.toMatchObject({ code: "service_unavailable" });
    });
  }, 20_000);

  it("gives up on a body that stops half way", async () => {
    await withStorage("half-body", async () => {
      await expect(getStorage().read("synthetic.pdf", 100)).rejects.toMatchObject({ code: "service_unavailable" });
      const stream = await getStorage().openReadStream("synthetic.pdf");
      await expect((async () => { for await (const chunk of stream) void chunk; })()).rejects.toMatchObject({ code: "service_unavailable" });
    });
  }, 20_000);
});
