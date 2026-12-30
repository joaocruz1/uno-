import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import {
  conversions,
  getDb,
  outboxEvents,
  subscriptions,
  uploadIntents,
  type UnoDatabase,
} from "@/db";
import { QuotaExceededError, reserveUsage } from "@/db/usage";
import { AppError } from "@/lib/errors";
import { productInputSchema } from "@/lib/product-header";
import { outputSizeSchema, sizeDimensions } from "@/lib/label-size";
import type { Actor } from "@/server/auth/actor";
import { assertUsageAvailable, effectivePlanFromSubscription, lockCurrentUsagePeriod, subscriptionEntitlementColumns } from "@/server/billing/entitlements";
import { publishPendingConversionJobs } from "@/server/queue/outbox";
import { getStorage, putNewObject, type StorageGateway } from "@/server/storage";
import {
  findUploadIntentForOrganization,
  inspectValidatedUpload,
  readValidatedUpload,
  type InspectedUpload,
  type ReadValidatedUpload,
  type UploadIntentRecord,
} from "@/server/uploads";

import { assertTemplateEligible, findTemplate, INITIAL_TEMPLATE, seedInitialDraftTemplate } from "./templates";

export const createConversionInputSchema = z.object({
  uploadIntentId: z.uuid(),
  template: z.string().max(128).optional(),
  size: outputSizeSchema,
  product: productInputSchema.optional(),
}).strict();

export type CreateConversionInput = z.infer<typeof createConversionInputSchema>;
export type AcceptedConversion = { id: string; status: "queued"; progress: 0; createdAt: string };

/** What the commit transaction needs about the snapshotted upload; never the bytes. */
type CommittedUpload = Pick<InspectedUpload, "contentLength" | "checksumSha256" | "originalFileName">;

type CommitInput = {
  actor: Pick<Actor, "organizationId" | "userId">;
  request: CreateConversionInput;
  intent: UploadIntentRecord;
  upload: CommittedUpload;
  snapshotKey: string;
  conversionId: string;
  reservationId: string;
  outboxId: string;
  now(): Date;
};

export type CreationDependencies = {
  storage: StorageGateway;
  loadIntent(organizationId: string, intentId: string): Promise<UploadIntentRecord>;
  /** Used when the intent carries a checksum: validates metadata only, then copies server-side. */
  inspectUpload(intent: UploadIntentRecord, storage: StorageGateway): Promise<InspectedUpload>;
  /** Fallback without a checksum: downloads, hashes and re-uploads the bytes. */
  readUpload(intent: UploadIntentRecord, storage: StorageGateway): Promise<ReadValidatedUpload>;
  commit(input: CommitInput): Promise<{ createdAt: Date; outboxId: string }>;
  recoverCommitted(input: Pick<CommitInput, "actor" | "intent" | "snapshotKey" | "conversionId">): Promise<{
    createdAt: Date;
    outboxId: string;
  } | null>;
  publish(eventId: string): Promise<void>;
  randomId(): string;
  now(): Date;
};

/**
 * Resolves an indeterminate commit result without risking deletion of a committed input.
 * Locking the upload intent waits for any transaction which consumed it to finish before
 * checking the conversion and its transactional outbox event.
 */
export async function recoverCommittedConversion(
  input: Pick<CommitInput, "actor" | "intent" | "snapshotKey" | "conversionId">,
  database: UnoDatabase = getDb(),
): Promise<{ createdAt: Date; outboxId: string } | null> {
  return database.transaction(async (transaction) => {
    await transaction.select({ id: uploadIntents.id }).from(uploadIntents)
      .where(and(
        eq(uploadIntents.organizationId, input.actor.organizationId),
        eq(uploadIntents.id, input.intent.id),
      ))
      .limit(1)
      .for("update");

    const rows = await transaction.select({
      createdAt: conversions.createdAt,
      inputObjectKey: conversions.inputObjectKey,
    }).from(conversions).where(and(
      eq(conversions.id, input.conversionId),
      eq(conversions.organizationId, input.actor.organizationId),
      eq(conversions.uploadIntentId, input.intent.id),
    )).limit(1);
    const conversion = rows[0];
    if (!conversion) return null;
    if (conversion.inputObjectKey !== input.snapshotKey) {
      throw new Error("conversion_commit_recovery_inconsistent");
    }

    const events = await transaction.select({ id: outboxEvents.id }).from(outboxEvents).where(and(
      eq(outboxEvents.organizationId, input.actor.organizationId),
      eq(outboxEvents.aggregateType, "conversion"),
      eq(outboxEvents.aggregateId, input.conversionId),
      eq(outboxEvents.type, "conversion.queued"),
    )).limit(1);
    if (!events[0]) throw new Error("conversion_commit_recovery_inconsistent");
    return { createdAt: conversion.createdAt, outboxId: events[0].id };
  });
}

async function consumedConflict(
  organizationId: string,
  uploadIntentId: string,
  database: Pick<UnoDatabase, "select">,
): Promise<never> {
  const existing = await database.select({ id: conversions.id }).from(conversions)
    .where(and(eq(conversions.organizationId, organizationId), eq(conversions.uploadIntentId, uploadIntentId))).limit(1);
  throw new AppError(
    "upload_already_consumed",
    "Este upload já foi utilizado.",
    409,
    existing[0] ? { conversionId: existing[0].id } : undefined,
  );
}

export async function commitConversion(input: CommitInput, database: UnoDatabase = getDb()) {
  return database.transaction(async (transaction) => {
    const locked = await transaction.select().from(uploadIntents)
      .where(and(eq(uploadIntents.organizationId, input.actor.organizationId), eq(uploadIntents.id, input.intent.id)))
      .limit(1).for("update");
    const intent = locked[0];
    if (!intent) throw new AppError("upload_not_found", "Upload não encontrado.", 404);
    if (intent.consumedAt) return consumedConflict(input.actor.organizationId, intent.id, transaction);

    if (process.env.NODE_ENV !== "production" && process.env.UNO_ALLOW_DRAFT_TEMPLATES === "true") {
      await seedInitialDraftTemplate(transaction);
    }
    const template = await findTemplate(input.request.template ?? INITIAL_TEMPLATE, transaction);
    assertTemplateEligible(template, input.request.size);

    const subscriptionRows = await transaction.select({
      ...subscriptionEntitlementColumns,
    }).from(subscriptions).where(eq(subscriptions.organizationId, input.actor.organizationId)).limit(1).for("update");
    const subscription = subscriptionRows[0];
    const decisionNow = input.now();
    if (intent.expiresAt <= decisionNow) throw new AppError("upload_expired", "Este upload expirou.", 410);
    const entitlement = effectivePlanFromSubscription(subscription, decisionNow);
    if (input.upload.contentLength > entitlement.plan.maxFileMB * 1_024 * 1_024) {
      throw new AppError("file_too_large", "O arquivo excede o limite permitido pelo plano atual.", 413);
    }
    const usagePeriod = await lockCurrentUsagePeriod(input.actor.organizationId, entitlement, decisionNow, transaction);
    assertUsageAvailable(usagePeriod, entitlement.plan.monthlyLimit);

    const dimensions = sizeDimensions(input.request.size);
    const created = await transaction.insert(conversions).values({
      id: input.conversionId,
      organizationId: input.actor.organizationId,
      createdByUserId: input.actor.userId,
      uploadIntentId: intent.id,
      templateId: template.id,
      templateVersion: template.version,
      engineVersion: template.engineVersion,
      status: "queued",
      source: "dashboard",
      originalFileName: input.upload.originalFileName,
      progress: 0,
      currentStage: "queued",
      outputPreset: input.request.size.preset,
      outputWidthMm: String(dimensions.widthMm),
      outputHeightMm: String(dimensions.heightMm),
      productHeader: input.request.product ?? null,
      inputObjectKey: input.snapshotKey,
      inputSha256: input.upload.checksumSha256,
      sourceByteLength: input.upload.contentLength,
      artifactsExpireAt: new Date(decisionNow.getTime() + entitlement.plan.retentionDays * 86_400_000),
      queuedAt: decisionNow,
      createdAt: decisionNow,
      updatedAt: decisionNow,
    }).returning({ createdAt: conversions.createdAt });

    try {
      await reserveUsage({
        reservationId: input.reservationId,
        organizationId: input.actor.organizationId,
        usagePeriodId: usagePeriod.id,
        conversionId: input.conversionId,
      }, transaction);
    } catch (error) {
      if (error instanceof QuotaExceededError) {
        throw new AppError("quota_exceeded", "A organização atingiu a cota mensal.", 403);
      }
      throw error;
    }
    const consumed = await transaction.update(uploadIntents).set({ consumedAt: decisionNow })
      .where(and(eq(uploadIntents.id, intent.id), eq(uploadIntents.organizationId, input.actor.organizationId), isNull(uploadIntents.consumedAt)))
      .returning({ id: uploadIntents.id });
    if (consumed.length !== 1) return consumedConflict(input.actor.organizationId, intent.id, transaction);

    await transaction.insert(outboxEvents).values({
      id: input.outboxId,
      organizationId: input.actor.organizationId,
      type: "conversion.queued",
      aggregateType: "conversion",
      aggregateId: input.conversionId,
      deduplicationKey: `conversion.queued.${input.conversionId}`,
      payload: { conversionId: input.conversionId },
    });
    return { createdAt: created[0]?.createdAt ?? decisionNow, outboxId: input.outboxId };
  });
}

function defaultDependencies(): CreationDependencies {
  const storage = getStorage();
  return {
    storage,
    randomId: randomUUID,
    now: () => new Date(),
    loadIntent: findUploadIntentForOrganization,
    inspectUpload: (intent, gateway) => inspectValidatedUpload(intent, { storage: gateway }),
    readUpload: (intent, gateway) => readValidatedUpload(intent, { storage: gateway }),
    commit: (input) => commitConversion(input),
    recoverCommitted: (input) => recoverCommittedConversion(input),
    async publish(eventId) {
      await publishPendingConversionJobs({ eventId, limit: 1 });
    },
  };
}

export async function createConversionFromUpload(
  actor: Pick<Actor, "organizationId" | "userId">,
  rawInput: unknown,
  dependencies: CreationDependencies = defaultDependencies(),
): Promise<AcceptedConversion> {
  const request = createConversionInputSchema.parse(rawInput);
  const intent = await dependencies.loadIntent(actor.organizationId, request.uploadIntentId);
  // With a declared checksum the signed PUT already bound the bytes and the worker re-hashes
  // the snapshot, so a metadata check plus a server-side copy replaces download + re-upload.
  const read = intent.checksumSha256 ? undefined : await dependencies.readUpload(intent, dependencies.storage);
  const source: InspectedUpload | ReadValidatedUpload = read ?? await dependencies.inspectUpload(intent, dependencies.storage);
  const conversionId = dependencies.randomId();
  const snapshotId = dependencies.randomId();
  const snapshotKey = `organizations/${actor.organizationId}/conversion-inputs/${snapshotId}.pdf`;
  if (read) {
    await putNewObject(dependencies.storage, snapshotKey, read.bytes, "application/pdf", read.contentLength);
  } else {
    await dependencies.storage.copy(intent.objectKey, snapshotKey, "application/pdf");
  }
  const upload: CommittedUpload = {
    contentLength: source.contentLength,
    checksumSha256: source.checksumSha256,
    originalFileName: source.originalFileName,
  };

  let committed: { createdAt: Date; outboxId: string };
  const commitInput: CommitInput = {
      actor,
      request,
      intent,
      upload,
      snapshotKey,
      conversionId,
      reservationId: dependencies.randomId(),
      outboxId: dependencies.randomId(),
      now: dependencies.now,
  };
  try {
    committed = await dependencies.commit(commitInput);
  } catch (error) {
    let recovered: { createdAt: Date; outboxId: string } | null;
    try {
      recovered = await dependencies.recoverCommitted(commitInput);
    } catch {
      // An unknown database result can include a committed transaction. The immutable
      // snapshot must remain available; a later orphan collector can prove and remove it.
      throw error;
    }
    if (!recovered) {
      await dependencies.storage.delete(snapshotKey).catch(() => undefined);
      throw error;
    }
    committed = recovered;
  }

  await dependencies.publish(committed.outboxId).catch(() => undefined);
  return { id: conversionId, status: "queued", progress: 0, createdAt: committed.createdAt.toISOString() };
}

export type { CommitInput, CommittedUpload };
