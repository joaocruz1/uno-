import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Readable } from "node:stream";

import { withDeadline } from "@/lib/deadline";
import { positiveIntegerEnv } from "@/lib/env";
import { AppError } from "@/lib/errors";
import { logFailure } from "@/lib/safe-log";

export const MAX_SIGNED_URL_SECONDS = 300;

export type StoredObjectHead = {
  contentLength: number;
  contentType?: string;
  checksumSha256?: string;
};

export type SignedUploadRequest = {
  key: string;
  contentLength: number;
  contentType: string;
  checksumSha256?: string;
  expiresInSeconds?: number;
};

export type SignedUpload = {
  url: string;
  headers: Record<string, string>;
  expiresAt: Date;
};

export interface StorageGateway {
  signUpload(input: SignedUploadRequest): Promise<SignedUpload>;
  signDownload(key: string, expiresInSeconds?: number): Promise<{ url: string; expiresAt: Date }>;
  head(key: string): Promise<StoredObjectHead>;
  getRange(key: string, maxBytes: number): Promise<Buffer>;
  read(key: string, maxBytes: number): Promise<Buffer>;
  putBytes(key: string, bytes: Buffer, contentType: string, maxBytes: number): Promise<void>;
  /** Server-side copy inside the private bucket; the body never leaves the storage provider. */
  copy(sourceKey: string, targetKey: string, contentType: string): Promise<void>;
  delete(key: string, abortSignal?: AbortSignal): Promise<void>;
  openReadStream(key: string, abortSignal?: AbortSignal): Promise<Readable>;
  beginMultipartUpload(key: string, contentType: string, abortSignal?: AbortSignal): Promise<string>;
  uploadPart(key: string, uploadId: string, partNumber: number, bytes: Buffer, abortSignal?: AbortSignal): Promise<string>;
  completeMultipartUpload(key: string, uploadId: string, parts: Array<{ partNumber: number; etag: string }>, abortSignal?: AbortSignal): Promise<void>;
  abortMultipartUpload(key: string, uploadId: string, abortSignal?: AbortSignal): Promise<void>;
}

type StorageState = { client?: S3Client; gateway?: StorageGateway };
const globalStorage = globalThis as typeof globalThis & { __unoStorage?: StorageState };
const state = globalStorage.__unoStorage ?? {};
if (process.env.NODE_ENV !== "production") globalStorage.__unoStorage = state;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new AppError("service_unavailable", "Serviço temporariamente indisponível.", 503);
  return value;
}

function bucket(): string {
  return required("S3_BUCKET");
}

function client(): S3Client {
  if (state.client) return state.client;
  const endpoint = required("S3_ENDPOINT");
  state.client = new S3Client({
    endpoint,
    region: required("S3_REGION"),
    credentials: {
      accessKeyId: required("S3_ACCESS_KEY_ID"),
      secretAccessKey: required("S3_SECRET_ACCESS_KEY"),
    },
    // Path-style keeps signed URLs on the endpoint host itself, which is the origin the
    // Content-Security-Policy allows. R2 and MinIO both accept it; opt out with "false".
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: { connectionTimeout: 5_000 },
  });
  return state.client;
}

function expiration(seconds = MAX_SIGNED_URL_SECONDS): { seconds: number; expiresAt: Date } {
  const bounded = Math.min(MAX_SIGNED_URL_SECONDS, Math.max(1, Math.trunc(seconds)));
  return { seconds: bounded, expiresAt: new Date(Date.now() + bounded * 1_000) };
}

function storageError(error: unknown): AppError {
  const candidate = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  if (candidate?.name === "NoSuchKey" || candidate?.name === "NotFound" || candidate?.$metadata?.httpStatusCode === 404) {
    return new AppError("upload_not_found", "Upload não encontrado.", 404);
  }
  if (error instanceof AppError) return error;
  logFailure("storage.request_failed", error);
  return new AppError("service_unavailable", "Serviço temporariamente indisponível.", 503);
}

/**
 * Deadline of one storage operation, body included: a fixed allowance plus one
 * second per MiB, so a large file is not cut while it is still flowing.
 */
function operationTimeoutMs(bytes = 0): number {
  return positiveIntegerEnv("UNO_STORAGE_TIMEOUT_MS", 30_000) + Math.ceil(bytes / (1_024 * 1_024)) * 1_000;
}

/** Runs one storage operation under its deadline and maps every failure to a safe error. */
async function bounded<T>(
  operation: string,
  work: (signal: AbortSignal) => Promise<T>,
  options: { bytes?: number; abortSignal?: AbortSignal } = {},
): Promise<T> {
  try {
    return await withDeadline(`storage.${operation}`, operationTimeoutMs(options.bytes), work, options.abortSignal);
  } catch (error) {
    throw storageError(error);
  }
}

async function bodyToBuffer(body: unknown, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new AppError("invalid_upload", "Upload inválido.", 400);
  }
  const chunks: Buffer[] = [];
  let length = 0;
  if (!body || !(Symbol.asyncIterator in Object(body))) {
    throw new AppError("service_unavailable", "Serviço temporariamente indisponível.", 503);
  }
  // Aborting the request does not end a body that already started to arrive.
  const abort = () => (body as { destroy?(error?: Error): void }).destroy?.(new Error("storage_body_aborted"));
  signal.addEventListener("abort", abort, { once: true });
  try {
    for await (const rawChunk of body as AsyncIterable<Uint8Array | string>) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      length += chunk.length;
      if (length > maxBytes) throw new AppError("file_too_large", "O arquivo excede o limite permitido.", 413);
      chunks.push(chunk);
    }
  } finally {
    signal.removeEventListener("abort", abort);
  }
  return Buffer.concat(chunks, length);
}

/** Ends a body that stops arriving. Time the consumer takes with a chunk does not count. */
async function* untilSilent(body: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const iterator = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await bounded("body", () => iterator.next());
      if (next.done) return;
      yield next.value;
    }
  } finally {
    (body as { destroy?(): void }).destroy?.();
  }
}

/**
 * Writes under a key nobody else uses. A write that failed or timed out may still
 * have been stored, and no row will ever point to it: remove it.
 */
export async function putNewObject(
  storage: Pick<StorageGateway, "putBytes" | "delete">,
  ...[key, bytes, contentType, maxBytes]: Parameters<StorageGateway["putBytes"]>
): Promise<void> {
  try {
    await storage.putBytes(key, bytes, contentType, maxBytes);
  } catch (error) {
    await storage.delete(key).catch((cause) => logFailure("storage.orphan_kept", cause));
    throw error;
  }
}

/** Server-side work on a large object takes time even though no byte passes here. */
const COPY_ALLOWANCE_BYTES = 60 * 1_024 * 1_024;

class S3StorageGateway implements StorageGateway {
  async signUpload(input: SignedUploadRequest): Promise<SignedUpload> {
    const { seconds, expiresAt } = expiration(input.expiresInSeconds);
    const headers: Record<string, string> = {
      "content-type": input.contentType,
      "content-length": String(input.contentLength),
    };
    if (input.checksumSha256) headers["x-amz-checksum-sha256"] = input.checksumSha256;
    try {
      const url = await getSignedUrl(
        client(),
        new PutObjectCommand({
          Bucket: bucket(),
          Key: input.key,
          ContentType: input.contentType,
          ContentLength: input.contentLength,
          ChecksumSHA256: input.checksumSha256,
        }),
        // Keep the checksum as a signed header: R2 rejects it when hoisted into the query string.
        { expiresIn: seconds, unhoistableHeaders: new Set(["x-amz-checksum-sha256"]) },
      );
      return { url, headers, expiresAt };
    } catch (error) {
      throw storageError(error);
    }
  }

  async signDownload(key: string, expiresInSeconds?: number): Promise<{ url: string; expiresAt: Date }> {
    const { seconds, expiresAt } = expiration(expiresInSeconds);
    try {
      const url = await getSignedUrl(client(), new GetObjectCommand({ Bucket: bucket(), Key: key }), { expiresIn: seconds });
      return { url, expiresAt };
    } catch (error) {
      throw storageError(error);
    }
  }

  async head(key: string): Promise<StoredObjectHead> {
    return bounded("head", async (abortSignal) => {
      const output = await client().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }), { abortSignal });
      if (output.ContentLength === undefined) throw new AppError("invalid_upload", "Upload inválido.", 400);
      return {
        contentLength: output.ContentLength,
        contentType: output.ContentType,
        checksumSha256: output.ChecksumSHA256,
      };
    });
  }

  async getRange(key: string, maxBytes: number): Promise<Buffer> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new AppError("invalid_upload", "Upload inválido.", 400);
    return bounded("get_range", async (abortSignal) => {
      const output = await client().send(
        new GetObjectCommand({ Bucket: bucket(), Key: key, Range: `bytes=0-${maxBytes - 1}` }),
        { abortSignal },
      );
      return bodyToBuffer(output.Body, maxBytes, abortSignal);
    }, { bytes: maxBytes });
  }

  async read(key: string, maxBytes: number): Promise<Buffer> {
    return bounded("read", async (abortSignal) => {
      const output = await client().send(new GetObjectCommand({ Bucket: bucket(), Key: key }), { abortSignal });
      if (output.ContentLength !== undefined && output.ContentLength > maxBytes) {
        (output.Body as { destroy?(): void } | undefined)?.destroy?.();
        throw new AppError("file_too_large", "O arquivo excede o limite permitido.", 413);
      }
      return bodyToBuffer(output.Body, maxBytes, abortSignal);
    }, { bytes: maxBytes });
  }

  async putBytes(key: string, bytes: Buffer, contentType: string, maxBytes: number): Promise<void> {
    if (bytes.length > maxBytes) throw new AppError("file_too_large", "O arquivo excede o limite permitido.", 413);
    await bounded("put", (abortSignal) => client().send(
      new PutObjectCommand({ Bucket: bucket(), Key: key, Body: bytes, ContentLength: bytes.length, ContentType: contentType }),
      { abortSignal },
    ), { bytes: bytes.length });
  }

  async copy(sourceKey: string, targetKey: string, contentType: string): Promise<void> {
    await bounded("copy", (abortSignal) => {
      const sourceBucket = bucket();
      return client().send(
        new CopyObjectCommand({
          Bucket: sourceBucket,
          Key: targetKey,
          CopySource: `${sourceBucket}/${sourceKey.split("/").map(encodeURIComponent).join("/")}`,
          MetadataDirective: "REPLACE",
          ContentType: contentType,
        }),
        { abortSignal },
      );
    }, { bytes: COPY_ALLOWANCE_BYTES });
  }

  async delete(key: string, external?: AbortSignal): Promise<void> {
    await bounded("delete", (abortSignal) => client().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }), { abortSignal }), { abortSignal: external });
  }

  /** The deadline covers the answer and then each wait for bytes; the reader may take its time between them. */
  async openReadStream(key: string, external?: AbortSignal): Promise<Readable> {
    return bounded("open", async (deadline) => {
      const abortSignal = external ? AbortSignal.any([deadline, external]) : deadline;
      const output = await client().send(new GetObjectCommand({ Bucket: bucket(), Key: key }), { abortSignal });
      if (!output.Body || !(Symbol.asyncIterator in Object(output.Body))) {
        throw new AppError("service_unavailable", "Serviço temporariamente indisponível.", 503);
      }
      return Readable.from(untilSilent(output.Body as AsyncIterable<Uint8Array>));
    }, { abortSignal: external });
  }

  async beginMultipartUpload(key: string, contentType: string, external?: AbortSignal): Promise<string> {
    return bounded("multipart_begin", async (abortSignal) => {
      const output = await client().send(new CreateMultipartUploadCommand({ Bucket: bucket(), Key: key, ContentType: contentType }), { abortSignal });
      if (!output.UploadId) throw new AppError("service_unavailable", "Serviço temporariamente indisponível.", 503);
      return output.UploadId;
    }, { abortSignal: external });
  }

  async uploadPart(key: string, uploadId: string, partNumber: number, bytes: Buffer, external?: AbortSignal): Promise<string> {
    return bounded("multipart_part", async (abortSignal) => {
      const output = await client().send(new UploadPartCommand({
        Bucket: bucket(), Key: key, UploadId: uploadId, PartNumber: partNumber, Body: bytes, ContentLength: bytes.length,
      }), { abortSignal });
      if (!output.ETag) throw new AppError("service_unavailable", "Serviço temporariamente indisponível.", 503);
      return output.ETag;
    }, { bytes: bytes.length, abortSignal: external });
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: Array<{ partNumber: number; etag: string }>, external?: AbortSignal): Promise<void> {
    await bounded("multipart_complete", (abortSignal) => client().send(new CompleteMultipartUploadCommand({
      Bucket: bucket(), Key: key, UploadId: uploadId,
      MultipartUpload: { Parts: parts.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })) },
    }), { abortSignal }), { bytes: COPY_ALLOWANCE_BYTES, abortSignal: external });
  }

  async abortMultipartUpload(key: string, uploadId: string, external?: AbortSignal): Promise<void> {
    await bounded("multipart_abort", (abortSignal) => client().send(
      new AbortMultipartUploadCommand({ Bucket: bucket(), Key: key, UploadId: uploadId }), { abortSignal },
    ), { abortSignal: external });
  }
}

export function getStorage(): StorageGateway {
  state.gateway ??= new S3StorageGateway();
  return state.gateway;
}

export const signPrivateUpload = (input: SignedUploadRequest) => getStorage().signUpload(input);
export const signPrivateDownload = (key: string, expiresInSeconds?: number) => getStorage().signDownload(key, expiresInSeconds);
export const headPrivateObject = (key: string) => getStorage().head(key);
export const getPrivateObjectRange = (key: string, maxBytes: number) => getStorage().getRange(key, maxBytes);
export const readPrivateObject = (key: string, maxBytes: number) => getStorage().read(key, maxBytes);
export const putPrivateBytes = (key: string, bytes: Buffer, contentType: string, maxBytes: number) =>
  getStorage().putBytes(key, bytes, contentType, maxBytes);
export const deletePrivateObject = (key: string) => getStorage().delete(key);
