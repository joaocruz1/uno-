import { createHash, randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import {
  conversionPages,
  conversions,
  getDb,
  outboxEvents,
  processingEvents,
  templates,
  usageReservations,
  type UnoDatabase,
} from "@/db";
import { confirmUsage, releaseUsage } from "@/db/usage";
import { EngineError } from "@/engine/errors";
import { convertPdfIsolated } from "@/engine/isolated";
import { findTemplateDefinition } from "@/engine/templates";
import {
  ENGINE_VERSION,
  type ConversionResult,
  type OutputSize,
  type ProgressEvent,
} from "@/engine/types";
import { withDeadline } from "@/lib/deadline";
import { positiveIntegerEnv } from "@/lib/env";
import { outputSizeSchema } from "@/lib/label-size";
import type { ProductHeader } from "@/lib/product-header";
import { logFailure } from "@/lib/safe-log";
import { hasLiveConversionJob } from "@/server/queue/conversion-queue";
import { getStorage, putNewObject, type StorageGateway } from "@/server/storage";

import { assertTemplateEligible, type TemplateEligibility } from "./templates";

const LEASE_MS = 60_000;
const RENEW_MS = 20_000;
const MAX_OUTPUT_BYTES = 150 * 1_024 * 1_024;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 4 * 60_000;

/** Wall-clock limit of one attempt, from download to commit. */
export function conversionAttemptTimeoutMs(): number {
  return positiveIntegerEnv("UNO_CONVERSION_JOB_TIMEOUT_MS", DEFAULT_ATTEMPT_TIMEOUT_MS);
}

export type ClaimRow = {
  id: string;
  organizationId: string;
  inputObjectKey: string;
  inputSha256: string;
  sourceByteLength: number;
  outputPreset: string;
  outputWidthMm: string;
  outputHeightMm: string;
  productHeader?: ProductHeader | null;
  templateKey: string;
  templateVersion: string;
  engineVersion: string;
  templateStatus: TemplateEligibility["status"];
  templateDefinition: TemplateEligibility["definition"];
  templateReleasedAt: Date | null;
  attempts: number;
  maxAttempts: number;
  token: string;
  /** When the conversion entered the queue; used only for the wait-time metric. */
  queuedAt?: Date | null;
};

/**
 * Wall-clock breakdown of one worker attempt, in milliseconds. `engineMs` is
 * the sum of the engine stages (the contractual `processingTimeMs`); the other
 * fields are what the engine does not see: queue wait, claim, download of the
 * input, start of the engine process until its first progress event, upload of
 * the output and the completion transaction.
 */
export type WorkerTimings = {
  queueWaitMs: number | null;
  claimMs: number;
  downloadMs: number;
  spawnMs: number | null;
  engineMs: number;
  convertMs: number;
  uploadMs: number;
  commitMs: number;
  wallMs: number;
};

class ProcessingContractError extends Error {
  readonly terminal = true;

  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ProcessingContractError";
  }
}

export type ProcessorDependencies = {
  database: UnoDatabase;
  storage: StorageGateway;
  convert(
    bytes: Uint8Array,
    size: OutputSize,
    template: string,
    onProgress: (event: ProgressEvent) => Promise<void>,
    options?: { product?: ProductHeader },
  ): Promise<ConversionResult>;
  randomId(): string;
  now(): Date;
  /** Wall-clock limit of one attempt; defaults to `conversionAttemptTimeoutMs()`. */
  attemptTimeoutMs?: number;
};

function defaults(): ProcessorDependencies {
  return {
    database: getDb(),
    storage: getStorage(),
    convert: convertPdfIsolated,
    randomId: randomUUID,
    now: () => new Date(),
  };
}

function outputSize(claim: ClaimRow): OutputSize {
  if (claim.outputPreset === "custom") {
    return outputSizeSchema.parse({
      preset: "custom",
      widthMm: Number(claim.outputWidthMm),
      heightMm: Number(claim.outputHeightMm),
    });
  }
  return outputSizeSchema.parse({ preset: claim.outputPreset });
}

export async function claimConversion(conversionId: string, token: string, dependencies: ProcessorDependencies): Promise<ClaimRow | undefined> {
  const lease = new Date(dependencies.now().getTime() + LEASE_MS);
  return dependencies.database.transaction(async (transaction) => {
    const rows = await transaction.select({
      id: conversions.id,
      organizationId: conversions.organizationId,
      inputObjectKey: conversions.inputObjectKey,
      inputSha256: conversions.inputSha256,
      sourceByteLength: conversions.sourceByteLength,
      outputPreset: conversions.outputPreset,
      outputWidthMm: conversions.outputWidthMm,
      outputHeightMm: conversions.outputHeightMm,
      productHeader: conversions.productHeader,
      templateKey: templates.key,
      templateVersion: conversions.templateVersion,
      engineVersion: conversions.engineVersion,
      templateStatus: templates.status,
      templateDefinition: templates.definition,
      templateReleasedAt: templates.releasedAt,
      attempts: conversions.attempts,
      maxAttempts: conversions.maxAttempts,
      queuedAt: conversions.queuedAt,
    }).from(conversions).innerJoin(templates, eq(templates.id, conversions.templateId))
      .where(and(
        eq(conversions.id, conversionId),
        sql`(${conversions.status} = 'queued' or (${conversions.status} = 'processing' and ${conversions.processingLeaseExpiresAt} < now()))`,
      ))
      .limit(1).for("update");
    const row = rows[0];
    if (!row || !row.inputSha256 || row.attempts >= row.maxAttempts) return undefined;
    const attempt = row.attempts + 1;
    const updated = await transaction.update(conversions).set({
      status: "processing",
      attempts: attempt,
      processingToken: token,
      processingLeaseExpiresAt: lease,
      processingStartedAt: sql`coalesce(${conversions.processingStartedAt}, now())`,
      currentStage: "processing",
      updatedAt: dependencies.now(),
    }).where(eq(conversions.id, conversionId)).returning({ id: conversions.id });
    if (updated.length !== 1) return undefined;
    await transaction.insert(processingEvents).values({
      organizationId: row.organizationId,
      conversionId,
      stage: "processing",
      progress: 0,
      attempt,
      metadata: {},
    });
    return { ...row, inputSha256: row.inputSha256, attempts: attempt, token };
  });
}

async function persistProgress(claim: ClaimRow, event: ProgressEvent, dependencies: ProcessorDependencies): Promise<void> {
  // One round trip per stage: the conversion row and its event are written in
  // a single data-modifying CTE, so the engine never waits on two statements.
  const now = dependencies.now();
  const result = await dependencies.database.execute<{ id: string }>(sql`
    with owned as (
      update conversions
      set progress = ${event.progress}, current_stage = ${event.stage},
          processing_lease_expires_at = ${new Date(now.getTime() + LEASE_MS)}, updated_at = ${now}
      where id = ${claim.id} and organization_id = ${claim.organizationId}
        and status = 'processing' and processing_token = ${claim.token}
      returning id
    )
    insert into processing_events (organization_id, conversion_id, stage, progress, attempt, metadata)
    select ${claim.organizationId}, ${claim.id}, ${event.stage}, ${event.progress}, ${claim.attempts}, '{}'::jsonb
    from owned
    returning id
  `);
  if (result.rows.length !== 1) throw new Error("conversion_claim_lost");
}

async function renewLease(claim: ClaimRow, dependencies: ProcessorDependencies): Promise<boolean> {
  const updated = await dependencies.database.update(conversions).set({
    processingLeaseExpiresAt: new Date(dependencies.now().getTime() + LEASE_MS),
    updatedAt: dependencies.now(),
  }).where(and(
    eq(conversions.id, claim.id),
    eq(conversions.status, "processing"),
    eq(conversions.processingToken, claim.token),
  )).returning({ id: conversions.id });
  return updated.length === 1;
}

async function stillOwnsClaim(claim: ClaimRow, dependencies: ProcessorDependencies): Promise<boolean> {
  const rows = await dependencies.database.select({ id: conversions.id }).from(conversions).where(and(
    eq(conversions.id, claim.id),
    eq(conversions.status, "processing"),
    eq(conversions.processingToken, claim.token),
  )).limit(1);
  return rows.length === 1;
}

async function reservationFor(claim: ClaimRow, database: Pick<UnoDatabase, "select">) {
  const rows = await database.select({ id: usageReservations.id }).from(usageReservations)
    .where(and(eq(usageReservations.organizationId, claim.organizationId), eq(usageReservations.conversionId, claim.id))).limit(1);
  return rows[0];
}

async function completeConversion(
  claim: ClaimRow,
  result: ConversionResult,
  outputKey: string,
  dependencies: ProcessorDependencies,
  timings: Omit<WorkerTimings, "commitMs" | "wallMs"> & { startedAtMs: number; commitStartedMs: number },
): Promise<boolean> {
  return dependencies.database.transaction(async (transaction) => {
    const processingTimeMs = Math.round(Object.values(result.timingsMs).reduce((total, value) => total + value, 0));
    const updated = await transaction.update(conversions).set({
      status: "completed",
      progress: 100,
      currentStage: "completed",
      outputObjectKey: outputKey,
      outputPages: result.pageCount,
      inputPages: result.pages.length,
      processingTimeMs,
      completedAt: dependencies.now(),
      processingToken: null,
      processingLeaseExpiresAt: null,
      errorCode: null,
      errorMessage: null,
      suggestedSize: null,
      updatedAt: dependencies.now(),
    }).where(and(
      eq(conversions.id, claim.id),
      eq(conversions.organizationId, claim.organizationId),
      eq(conversions.status, "processing"),
      eq(conversions.processingToken, claim.token),
    )).returning({ id: conversions.id });
    if (updated.length !== 1) return false;
    await transaction.insert(conversionPages).values(result.pages.map((page) => ({
      organizationId: claim.organizationId,
      conversionId: claim.id,
      pageNumber: page.pageNumber,
      role: page.role,
      kind: page.kind,
      rotationDegrees: page.rotation,
      widthPoints: "283.465",
      heightPoints: "425.197",
    }))).onConflictDoNothing({ target: [conversionPages.conversionId, conversionPages.pageNumber] });
    const stageDurations = Object.entries(result.timingsMs)
      .map(([stage, duration]) => sql`(${stage}, ${Math.round(duration)}::integer)`);
    if (stageDurations.length > 0) {
      await transaction.execute(sql`
        update processing_events as event set duration_ms = stage.duration_ms
        from (values ${sql.join(stageDurations, sql`, `)}) as stage(name, duration_ms)
        where event.organization_id = ${claim.organizationId} and event.conversion_id = ${claim.id}
          and event.attempt = ${claim.attempts} and event.stage = stage.name
      `);
    }
    const { startedAtMs, commitStartedMs, ...measured } = timings;
    const workerTimings: WorkerTimings = {
      ...measured,
      commitMs: Math.round(performance.now() - commitStartedMs),
      wallMs: Math.round(performance.now() - startedAtMs),
    };
    await transaction.insert(processingEvents).values({
      organizationId: claim.organizationId,
      conversionId: claim.id,
      stage: "completed",
      progress: 100,
      attempt: claim.attempts,
      durationMs: processingTimeMs,
      metadata: { timings: workerTimings },
    });
    logWorkerTimings(claim, workerTimings);
    const reservation = await reservationFor(claim, transaction);
    if (!reservation) throw new Error("usage_reservation_not_found");
    await confirmUsage(reservation.id, claim.organizationId, transaction);
    await transaction.insert(outboxEvents).values({
      id: dependencies.randomId(),
      organizationId: claim.organizationId,
      type: "conversion.completed",
      aggregateType: "conversion",
      aggregateId: claim.id,
      deduplicationKey: `conversion.completed.${claim.id}`,
      payload: { conversionId: claim.id },
    }).onConflictDoNothing({ target: outboxEvents.deduplicationKey });
    return true;
  });
}

type SafeFailure = { code: string; message: string; terminal: boolean; suggestedSize?: OutputSize };

export function assertProcessingClaimSupported(claim: ClaimRow): void {
  if (claim.engineVersion !== ENGINE_VERSION) {
    throw new ProcessingContractError(
      "unsupported_engine_version",
      "A versão do processador desta conversão não está disponível.",
    );
  }
  if (!findTemplateDefinition(claim.templateKey, claim.templateVersion)) {
    throw new ProcessingContractError(
      "unsupported_template_version",
      "A versão do modelo desta conversão não está disponível.",
    );
  }
  try {
    assertTemplateEligible({
      engineVersion: claim.engineVersion,
      status: claim.templateStatus,
      definition: claim.templateDefinition,
      releasedAt: claim.templateReleasedAt,
    }, outputSize(claim));
  } catch {
    throw new ProcessingContractError(
      "template_not_released",
      "O modelo e o formato desta conversão não estão disponíveis.",
    );
  }
}

export function assertEngineResultMatchesClaim(claim: ClaimRow, result: ConversionResult): void {
  if (
    result.versions.engine !== claim.engineVersion ||
    result.versions.templateKey !== claim.templateKey ||
    result.versions.template !== claim.templateVersion
  ) {
    throw new ProcessingContractError(
      "processing_version_mismatch",
      "A versão do resultado não corresponde à conversão solicitada.",
    );
  }
}

function safeFailure(error: unknown): SafeFailure {
  if (error instanceof ProcessingContractError) {
    return { code: error.code, message: error.message, terminal: true };
  }
  if (error instanceof EngineError) {
    return { code: error.code, message: error.message, terminal: error.terminal, suggestedSize: error.suggestedSize };
  }
  return { code: "processing_unavailable", message: "O processamento falhou temporariamente.", terminal: false };
}

async function failOrRetry(
  claim: ClaimRow,
  failure: SafeFailure,
  dependencies: ProcessorDependencies,
  options: { requireExpiredLease?: boolean } = {},
): Promise<"failed" | "retry" | "stale"> {
  const terminal = failure.terminal || claim.attempts >= claim.maxAttempts;
  return dependencies.database.transaction(async (transaction) => {
    const ownershipConditions = [
      eq(conversions.id, claim.id),
      eq(conversions.status, "processing"),
      eq(conversions.processingToken, claim.token),
    ];
    if (options.requireExpiredLease) {
      ownershipConditions.push(sql`${conversions.processingLeaseExpiresAt} < now()`);
    }
    const updated = await transaction.update(conversions).set({
      status: terminal ? "failed" : "queued",
      currentStage: terminal ? "failed" : "retrying",
      errorCode: terminal ? failure.code : null,
      errorMessage: terminal ? failure.message : null,
      suggestedSize: terminal && failure.suggestedSize ? JSON.stringify(failure.suggestedSize) : null,
      processingToken: null,
      processingLeaseExpiresAt: null,
      updatedAt: dependencies.now(),
    }).where(and(...ownershipConditions)).returning({ id: conversions.id });
    if (updated.length !== 1) return "stale" as const;
    await transaction.insert(processingEvents).values({
      organizationId: claim.organizationId,
      conversionId: claim.id,
      stage: terminal ? "failed" : "retrying",
      progress: 0,
      attempt: claim.attempts,
      metadata: { code: failure.code },
    });
    if (!terminal) {
      await transaction.insert(outboxEvents).values({
        id: dependencies.randomId(),
        organizationId: claim.organizationId,
        type: "conversion.queued",
        aggregateType: "conversion",
        aggregateId: claim.id,
        deduplicationKey: `conversion.retry.${claim.id}.${claim.attempts}`,
        payload: { conversionId: claim.id },
        availableAt: new Date(dependencies.now().getTime() + Math.min(30_000, 2_000 * 2 ** (claim.attempts - 1))),
      }).onConflictDoNothing({ target: outboxEvents.deduplicationKey });
      return "retry" as const;
    }
    const reservation = await reservationFor(claim, transaction);
    if (reservation) await releaseUsage(reservation.id, claim.organizationId, transaction);
    await transaction.insert(outboxEvents).values({
      id: dependencies.randomId(),
      organizationId: claim.organizationId,
      type: "conversion.failed",
      aggregateType: "conversion",
      aggregateId: claim.id,
      deduplicationKey: `conversion.failed.${claim.id}`,
      payload: { conversionId: claim.id, errorCode: failure.code },
    }).onConflictDoNothing({ target: outboxEvents.deduplicationKey });
    return "failed" as const;
  });
}

export async function reconcileExhaustedConversion(conversionId: string, dependencies: ProcessorDependencies = defaults()): Promise<void> {
  const rows = await dependencies.database.select().from(conversions)
    .where(and(
      eq(conversions.id, conversionId),
      eq(conversions.status, "processing"),
      sql`${conversions.attempts} >= ${conversions.maxAttempts}`,
      sql`${conversions.processingLeaseExpiresAt} < now()`,
    ))
    .limit(1);
  const row = rows[0];
  if (!row || !row.processingToken) return;
  const template = await dependencies.database.select({
    key: templates.key,
    status: templates.status,
    definition: templates.definition,
    releasedAt: templates.releasedAt,
  }).from(templates).where(eq(templates.id, row.templateId)).limit(1);
  await failOrRetry({
    id: row.id,
    organizationId: row.organizationId,
    inputObjectKey: row.inputObjectKey,
    inputSha256: row.inputSha256 ?? "",
    sourceByteLength: row.sourceByteLength,
    outputPreset: row.outputPreset,
    outputWidthMm: row.outputWidthMm,
    outputHeightMm: row.outputHeightMm,
    templateKey: template[0]?.key ?? "mercado-livre",
    templateVersion: row.templateVersion,
    engineVersion: row.engineVersion,
    templateStatus: template[0]?.status ?? "RETIRED",
    templateDefinition: template[0]?.definition ?? {},
    templateReleasedAt: template[0]?.releasedAt ?? null,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    token: row.processingToken,
  }, { code: "processing_unavailable", message: "Não foi possível concluir o processamento.", terminal: true }, dependencies, {
    requireExpiredLease: true,
  });
}

async function reconcileAttemptOutput(
  claim: ClaimRow,
  outputKey: string,
  dependencies: ProcessorDependencies,
): Promise<"committed" | "orphan"> {
  return dependencies.database.transaction(async (transaction) => {
    const rows = await transaction.select({
      status: conversions.status,
      outputObjectKey: conversions.outputObjectKey,
    }).from(conversions).where(and(
      eq(conversions.id, claim.id),
      eq(conversions.organizationId, claim.organizationId),
    )).limit(1).for("update");
    const row = rows[0];
    return row?.status === "completed" && row.outputObjectKey === outputKey ? "committed" : "orphan";
  });
}

export async function recoverQueuedConversion(
  conversionId: string,
  recoveryKey: string,
  dependencies: ProcessorDependencies = defaults(),
): Promise<boolean> {
  return dependencies.database.transaction(async (transaction) => {
    const rows = await transaction.select({
      id: conversions.id,
      organizationId: conversions.organizationId,
      status: conversions.status,
    }).from(conversions).where(eq(conversions.id, conversionId)).limit(1).for("update");
    const row = rows[0];
    if (!row || row.status !== "queued") return false;
    await transaction.insert(outboxEvents).values({
      id: dependencies.randomId(),
      organizationId: row.organizationId,
      type: "conversion.queued",
      aggregateType: "conversion",
      aggregateId: row.id,
      deduplicationKey: `conversion.queue-recovery.${row.id}.${recoveryKey.replace(/[^A-Za-z0-9_-]/g, "-")}`,
      payload: { conversionId: row.id },
      availableAt: new Date(dependencies.now().getTime() + 5_000),
    }).onConflictDoNothing({ target: outboxEvents.deduplicationKey });
    return true;
  });
}

const ORPHAN_SCAN_LIMIT = 500;
const ORPHAN_RECOVERY_LIMIT = 50;

/**
 * Gives a new job to queued conversions that lost theirs (Redis flushed, job
 * settled without a claim). A conversion whose job is still waiting, or whose
 * outbox event is still to be published, is left alone: with the consumer
 * stopped, recovering it again every minute only piled duplicates on the queue.
 */
export async function recoverOrphanedQueuedConversions(
  dependencies: ProcessorDependencies = defaults(),
  hasLiveJob: (conversionId: string, outboxEventId: string) => Promise<boolean> = hasLiveConversionJob,
): Promise<number> {
  const result = await dependencies.database.execute<{ id: string; event_id: string | null }>(sql`
    with waiting as (
      select id, updated_at from conversions
      where status = 'queued' and updated_at < now() - interval '30 seconds'
      order by updated_at limit ${ORPHAN_SCAN_LIMIT}
    ), latest as (
      select distinct on (o.aggregate_id) o.aggregate_id, o.id, o.status
      from outbox_events o join waiting w on w.id = o.aggregate_id
      where o.type = 'conversion.queued'
      order by o.aggregate_id, (o.status <> 'PUBLISHED') desc, o.published_at desc nulls last, o.created_at desc
    )
    select w.id, l.id as event_id
    from waiting w left join latest l on l.aggregate_id = w.id
    where l.id is null or l.status = 'PUBLISHED'
    order by w.updated_at
  `);
  const bucket = Math.floor(dependencies.now().getTime() / 60_000);
  let recovered = 0;
  for (const row of result.rows) {
    if (recovered >= ORPHAN_RECOVERY_LIMIT) break;
    if (row.event_id && await hasLiveJob(row.id, row.event_id)) continue;
    if (await recoverQueuedConversion(row.id, `orphan-${bucket}`, dependencies)) recovered += 1;
  }
  return recovered;
}

export async function reconcileExpiredConversionClaims(dependencies: ProcessorDependencies = defaults()): Promise<number> {
  const expired = await dependencies.database.select({ id: conversions.id }).from(conversions)
    .where(and(eq(conversions.status, "processing"), sql`${conversions.processingLeaseExpiresAt} < now()`))
    .limit(50);
  let recovered = 0;
  for (const candidate of expired) {
    const action = await dependencies.database.transaction(async (transaction) => {
      const rows = await transaction.select().from(conversions).where(eq(conversions.id, candidate.id)).limit(1).for("update");
      const row = rows[0];
      if (!row || row.status !== "processing" || !row.processingToken || !row.processingLeaseExpiresAt || row.processingLeaseExpiresAt >= dependencies.now()) {
        return "none" as const;
      }
      if (row.attempts >= row.maxAttempts) {
        await transaction.update(conversions).set({
          processingToken: dependencies.randomId(),
          processingLeaseExpiresAt: new Date(dependencies.now().getTime() - 1),
          updatedAt: dependencies.now(),
        }).where(and(eq(conversions.id, row.id), eq(conversions.processingToken, row.processingToken)));
        return "exhausted" as const;
      }
      await transaction.update(conversions).set({
        status: "queued",
        currentStage: "recovered",
        processingToken: null,
        processingLeaseExpiresAt: null,
        updatedAt: dependencies.now(),
      }).where(and(eq(conversions.id, row.id), eq(conversions.processingToken, row.processingToken)));
      await transaction.insert(outboxEvents).values({
        id: dependencies.randomId(),
        organizationId: row.organizationId,
        type: "conversion.queued",
        aggregateType: "conversion",
        aggregateId: row.id,
        deduplicationKey: `conversion.recovered.${row.id}.${row.attempts}`,
        payload: { conversionId: row.id },
      }).onConflictDoNothing({ target: outboxEvents.deduplicationKey });
      return "recovered" as const;
    });
    if (action === "exhausted") await reconcileExhaustedConversion(candidate.id, dependencies);
    if (action !== "none") recovered += 1;
  }
  return recovered;
}

function logWorkerTimings(claim: ClaimRow, timings: WorkerTimings): void {
  if (process.env.VITEST === "true") return;
  // One structured line per completed attempt, for the service logs. No file
  // names or customer data: identifiers and durations only.
  console.log(JSON.stringify({ event: "conversion.completed", conversionId: claim.id, attempt: claim.attempts, ...timings }));
}

export async function processConversion(conversionId: string, dependencies: ProcessorDependencies = defaults()): Promise<void> {
  const startedAtMs = performance.now();
  const claim = await claimConversion(conversionId, dependencies.randomId(), dependencies);
  if (!claim) {
    await reconcileExhaustedConversion(conversionId, dependencies);
    return;
  }
  const claimMs = Math.round(performance.now() - startedAtMs);
  const queueWaitMs = claim.queuedAt ? Math.max(0, dependencies.now().getTime() - claim.queuedAt.getTime()) : null;
  let claimLost = false;
  const renewal = setInterval(() => {
    // A renewal that errors does not prove the claim is gone; the token decides.
    void renewLease(claim, dependencies).then(
      (owned) => { if (!owned) claimLost = true; },
      (error) => logFailure("conversion.lease_renewal_failed", error),
    );
  }, RENEW_MS);
  renewal.unref();
  try {
    await withDeadline(
      "conversion.attempt",
      dependencies.attemptTimeoutMs ?? conversionAttemptTimeoutMs(),
      (signal) => runAttempt(claim, { startedAtMs, claimMs, queueWaitMs }, () => claimLost || signal.aborted, dependencies),
    );
  } catch (error) {
    // From here on the attempt no longer renews its lease. Whatever an abandoned
    // operation still delivers is fenced by the claim token.
    clearInterval(renewal);
    claimLost = true;
    if (!await stillOwnsClaim(claim, dependencies)) return;
    const failure = safeFailure(error);
    if (!failure.terminal) logFailure("conversion.attempt_failed", error, { conversionId: claim.id, attempt: claim.attempts });
    const disposition = await failOrRetry(claim, failure, dependencies);
    if (disposition === "retry") throw error;
  } finally {
    clearInterval(renewal);
  }
}

/** One attempt, from download to commit. Throws on any failure; the caller settles the claim. */
async function runAttempt(
  claim: ClaimRow,
  measured: { startedAtMs: number; claimMs: number; queueWaitMs: number | null },
  claimLost: () => boolean,
  dependencies: ProcessorDependencies,
): Promise<void> {
  assertProcessingClaimSupported(claim);
  const downloadStartedMs = performance.now();
  const input = await dependencies.storage.read(claim.inputObjectKey, claim.sourceByteLength);
  const downloadMs = Math.round(performance.now() - downloadStartedMs);
  if (claimLost()) return;
  if (input.length !== claim.sourceByteLength || createHash("sha256").update(input).digest("hex") !== claim.inputSha256) {
    throw new ProcessingContractError(
      "input_integrity_failed",
      "A integridade do arquivo de entrada não pôde ser confirmada.",
    );
  }
  const convertStartedMs = performance.now();
  let spawnMs: number | null = null;
  const result = await dependencies.convert(
    input,
    outputSize(claim),
    `${claim.templateKey}@${claim.templateVersion}`,
    async (event) => {
      spawnMs ??= Math.round(performance.now() - convertStartedMs);
      if (claimLost()) throw new Error("conversion_claim_lost");
      await persistProgress(claim, event, dependencies);
    },
    claim.productHeader ? { product: claim.productHeader } : {},
  );
  const convertMs = Math.round(performance.now() - convertStartedMs);
  assertEngineResultMatchesClaim(claim, result);
  if (claimLost() || !await stillOwnsClaim(claim, dependencies)) return;
  const outputKey = `organizations/${claim.organizationId}/conversion-outputs/${claim.id}/${claim.token}.pdf`;
  const output = Buffer.from(result.bytes);
  const uploadStartedMs = performance.now();
  await putNewObject(dependencies.storage, outputKey, output, "application/pdf", MAX_OUTPUT_BYTES);
  const uploadMs = Math.round(performance.now() - uploadStartedMs);
  const engineMs = Math.round(Object.values(result.timingsMs).reduce((total, value) => total + value, 0));
  try {
    const completed = await completeConversion(claim, result, outputKey, dependencies, {
      ...measured, commitStartedMs: performance.now(), downloadMs, spawnMs, engineMs, convertMs, uploadMs,
    });
    if (!completed) await discardOutput(outputKey, dependencies);
  } catch (error) {
    try {
      const disposition = await reconcileAttemptOutput(claim, outputKey, dependencies);
      if (disposition === "orphan") await discardOutput(outputKey, dependencies);
    } catch {
      // A failed reconciliation can hide a committed completion. Preserve the
      // attempt object until a later collector can prove it is unreferenced.
    }
    throw error;
  }
}

async function discardOutput(outputKey: string, dependencies: ProcessorDependencies): Promise<void> {
  await dependencies.storage.delete(outputKey).catch((error) => logFailure("conversion.orphan_output_kept", error));
}
