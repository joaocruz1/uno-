import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { conversions, organizations, outboxEvents, templates, usagePeriods, usageReservations, user, type UnoDatabase } from "@/db";
import * as schema from "@/db/schema";
import type { ConversionResult } from "@/engine/types";
import { processConversion, recoverOrphanedQueuedConversions, type ProcessorDependencies } from "@/server/conversions/processor";
import { queueStatus, readPublicQueueHealth, readQueueSnapshot } from "@/server/queue/health";
import type { StorageGateway } from "@/server/storage";

const USER = "00000000-0000-4000-8000-000000000001";
const ORG = "00000000-0000-4000-8000-000000000101";
const TEMPLATE = "00000000-0000-4000-8000-000000000201";
const PERIOD = "00000000-0000-4000-8000-000000000301";
const PDF = Buffer.from("%PDF-1.7 synthetic only");

const pglite = new PGlite();
const database = drizzle(pglite, { schema }) as unknown as UnoDatabase;

const RESULT: ConversionResult = {
  bytes: new Uint8Array([1, 2, 3]),
  pageCount: 1,
  widthMm: 100,
  heightMm: 150,
  versions: { engine: "0.1.0", templateKey: "mercado-livre", template: "1.0.0" },
  validation: {} as ConversionResult["validation"],
  timingsMs: { analyze: 1, detect: 1, extract: 1, layout: 1, compose: 1, validate: 1 },
  pages: [],
};

const never = () => new Promise<never>(() => undefined);

function harness(overrides: Partial<StorageGateway> = {}, attemptTimeoutMs = 300) {
  const objects = new Map<string, Buffer>();
  const storage = {
    read: vi.fn(async () => PDF),
    putBytes: vi.fn(async (key: string, bytes: Buffer) => { objects.set(key, bytes); }),
    delete: vi.fn(async (key: string) => { objects.delete(key); }),
    ...overrides,
  } as unknown as StorageGateway;
  const dependencies: ProcessorDependencies = {
    database,
    storage,
    convert: vi.fn(async () => ({ ...RESULT, pages: [{ pageNumber: 1, role: "logistics", kind: "digital", rotation: 0, regionCount: 1 }] }) as unknown as ConversionResult),
    randomId: randomUUID,
    now: () => new Date(),
    attemptTimeoutMs,
  };
  return { objects, storage, dependencies };
}

async function seedConversion(input: { attempts?: number; queuedMinutesAgo?: number } = {}): Promise<string> {
  const id = randomUUID();
  const at = new Date(Date.now() - (input.queuedMinutesAgo ?? 0) * 60_000);
  await database.insert(conversions).values({
    id, organizationId: ORG, templateId: TEMPLATE, templateVersion: "1.0.0", engineVersion: "0.1.0",
    outputPreset: "100x150", outputWidthMm: "100", outputHeightMm: "150",
    inputObjectKey: `organizations/${ORG}/conversion-inputs/${id}.pdf`,
    inputSha256: createHash("sha256").update(PDF).digest("hex"), sourceByteLength: PDF.length,
    attempts: input.attempts ?? 0, queuedAt: at, createdAt: at, updatedAt: at,
  });
  await database.insert(usageReservations).values({ organizationId: ORG, usagePeriodId: PERIOD, conversionId: id });
  await database.update(usagePeriods).set({ reserved: sql`${usagePeriods.reserved} + 1` }).where(eq(usagePeriods.id, PERIOD));
  return id;
}

const conversion = async (id: string) => (await database.select().from(conversions).where(eq(conversions.id, id)))[0]!;
const usage = async () => (await database.select({ reserved: usagePeriods.reserved, confirmed: usagePeriods.confirmed }).from(usagePeriods))[0]!;
const events = async (id: string, type: string) => database.select().from(outboxEvents)
  .where(and(eq(outboxEvents.aggregateId, id), eq(outboxEvents.type, type)));

beforeAll(async () => {
  const directory = fileURLToPath(new URL("../drizzle", import.meta.url));
  for (const name of (await readdir(directory)).filter((entry) => /^\d{4}_.*\.sql$/.test(entry)).sort()) {
    const migration = await readFile(`${directory}/${name}`, "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) if (statement.trim()) await pglite.exec(statement);
  }
  await database.insert(user).values({ id: USER, name: "Synthetic", email: "resilience@example.test", emailVerified: true });
  await database.insert(organizations).values({ id: ORG, name: "Resilience", slug: "resilience", ownerUserId: USER });
  await database.insert(templates).values({
    id: TEMPLATE, key: "mercado-livre", version: "1.0.0", displayName: "Mercado Livre", engineVersion: "0.1.0",
    status: "RELEASED", releasedAt: new Date(),
    definition: { releasedSizes: [{ widthMm: 100, heightMm: 150, automaticReportSha256: "a".repeat(64), physicalProofSha256: "b".repeat(64), approvedAt: new Date().toISOString() }] },
  });
}, 90_000);

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubEnv("UNO_ALLOW_UNRELEASED_TEMPLATES", "true");
  await database.delete(usageReservations);
  await database.delete(outboxEvents);
  await database.delete(conversions);
  await database.delete(usagePeriods);
  await database.insert(usagePeriods).values({ id: PERIOD, organizationId: ORG, periodStart: new Date("2026-12-01"), periodEnd: new Date("2027-01-01"), limit: 100 });
});

afterAll(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await pglite.close(); });

describe("a conversion attempt that never answers", () => {
  it("frees the slot at the deadline, goes back to the queue and is charged once", async () => {
    const id = await seedConversion();
    let release!: (bytes: Buffer) => void;
    const stuck = harness({ read: vi.fn(() => new Promise<Buffer>((resolve) => { release = resolve; })) });

    await expect(processConversion(id, stuck.dependencies)).rejects.toMatchObject({ code: "deadline_exceeded" });
    expect(await conversion(id)).toMatchObject({ status: "queued", attempts: 1, processingToken: null });
    expect(await events(id, "conversion.queued")).toHaveLength(1);
    expect(await usage()).toEqual({ reserved: 1, confirmed: 0 });

    const healthy = harness();
    await processConversion(id, healthy.dependencies);
    const done = await conversion(id);
    expect(done).toMatchObject({ status: "completed", attempts: 2 });

    // The abandoned download finally answers: nothing of it may count.
    release(PDF);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await conversion(id)).outputObjectKey).toBe(done.outputObjectKey);
    expect(stuck.objects.size).toBe(0);
    expect(await usage()).toEqual({ reserved: 0, confirmed: 1 });
    expect(await events(id, "conversion.completed")).toHaveLength(1);
  }, 20_000);

  it("discards the object of an upload that only finishes after the deadline", async () => {
    const id = await seedConversion();
    const late = harness();
    let finish!: () => void;
    late.storage.putBytes = vi.fn((key: string, bytes: Buffer) => new Promise<void>((resolve) => {
      finish = () => { late.objects.set(key, bytes); resolve(); };
    }));
    await expect(processConversion(id, late.dependencies)).rejects.toMatchObject({ code: "deadline_exceeded" });
    finish();
    await vi.waitFor(() => expect(late.storage.delete).toHaveBeenCalledOnce());
    expect(late.objects.size).toBe(0);
    expect(await conversion(id)).toMatchObject({ status: "queued", outputObjectKey: null });
    expect(await events(id, "conversion.completed")).toHaveLength(0);
  }, 20_000);

  it("discards the object of an upload whose answer never came", async () => {
    const id = await seedConversion();
    const lost = harness();
    lost.storage.putBytes = vi.fn(async (key: string, bytes: Buffer) => {
      lost.objects.set(key, bytes);
      throw new Error("synthetic_timeout");
    });
    await expect(processConversion(id, lost.dependencies)).rejects.toThrow("synthetic_timeout");
    expect(lost.objects.size).toBe(0);
    expect(await conversion(id)).toMatchObject({ status: "queued", outputObjectKey: null });
  }, 20_000);

  it("fails for good on the last attempt and gives the quota back once", async () => {
    const id = await seedConversion({ attempts: 2 });
    const stuck = harness({ read: vi.fn(never) });
    await processConversion(id, stuck.dependencies);
    await processConversion(id, stuck.dependencies);
    expect(await conversion(id)).toMatchObject({ status: "failed", errorCode: "processing_unavailable" });
    expect(await usage()).toEqual({ reserved: 0, confirmed: 0 });
    expect(await events(id, "conversion.failed")).toHaveLength(1);
  }, 20_000);
});

describe("queued conversions and their jobs", () => {
  async function publishedEvent(id: string) {
    await database.insert(outboxEvents).values({
      organizationId: ORG, type: "conversion.queued", aggregateType: "conversion", aggregateId: id,
      deduplicationKey: `conversion.queued.${id}`, payload: { conversionId: id }, status: "PUBLISHED", publishedAt: new Date(),
    });
  }

  it("does not pile up jobs while the consumer is stopped, however long it takes", async () => {
    const id = await seedConversion({ queuedMinutesAgo: 60 });
    await publishedEvent(id);
    const { dependencies } = harness();
    for (let minute = 0; minute < 30; minute += 1) {
      const at = new Date(Date.now() + minute * 60_000);
      expect(await recoverOrphanedQueuedConversions({ ...dependencies, now: () => at }, async () => true)).toBe(0);
    }
    expect(await events(id, "conversion.queued")).toHaveLength(1);
  });

  it("gives one new job to a conversion whose job is gone, oldest first", async () => {
    const newer = await seedConversion({ queuedMinutesAgo: 5 });
    const older = await seedConversion({ queuedMinutesAgo: 50 });
    await publishedEvent(newer);
    await publishedEvent(older);
    const asked: string[] = [];
    const gone = async (id: string) => { asked.push(id); return false; };
    const { dependencies } = harness();
    expect(await recoverOrphanedQueuedConversions(dependencies, gone)).toBe(2);
    expect(asked).toEqual([older, newer]);
    // The recovery event is still waiting for publication: nothing to add.
    expect(await recoverOrphanedQueuedConversions({ ...dependencies, now: () => new Date(Date.now() + 120_000) }, gone)).toBe(0);
    expect(await events(older, "conversion.queued")).toHaveLength(2);
  });
});

describe("queue health", () => {
  it("reports age and last completion of the installation, with no identifier", async () => {
    const id = await seedConversion({ queuedMinutesAgo: 20 });
    const health = await readPublicQueueHealth(() => readQueueSnapshot(database));
    expect(health.status).toBe("stalled");
    expect(health.oldestQueuedSeconds).toBeGreaterThanOrEqual(1_199);
    expect(health.lastCompletedAt).toBeNull();
    expect(Object.keys(health).sort()).toEqual(["lastCompletedAt", "oldestQueuedSeconds", "status"]);

    const completed = harness();
    await processConversion(id, completed.dependencies);
    const after = await readPublicQueueHealth(() => readQueueSnapshot(database));
    expect(after).toMatchObject({ status: "ok", oldestQueuedSeconds: null });
    expect(Date.now() - Date.parse(after.lastCompletedAt!)).toBeLessThan(60_000);
    expect(JSON.stringify(after)).not.toContain(ORG);
  });

  it("ignores rows no worker can take and tells a slow queue from a stopped one", async () => {
    await seedConversion({ attempts: 3, queuedMinutesAgo: 90 });
    expect((await readQueueSnapshot(database)).oldestQueuedMs).toBeNull();
    const now = new Date();
    expect(queueStatus({ oldestQueuedMs: 10 * 60_000, lastCompletedAt: new Date(now.getTime() - 10_000) }, now)).toBe("delayed");
    expect(queueStatus({ oldestQueuedMs: 10 * 60_000, lastCompletedAt: new Date(now.getTime() - 3_600_000) }, now)).toBe("stalled");
    expect(queueStatus({ oldestQueuedMs: 60_000, lastCompletedAt: null }, now)).toBe("ok");
  });

  it("answers `unknown` instead of hanging when the database does not answer", async () => {
    expect((await readPublicQueueHealth(never, () => new Date(), 50)).status).toBe("unknown");
  });
});
