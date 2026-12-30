import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";

import { logFailure } from "@/lib/safe-log";

import * as schema from "./schema";

type UnoDatabase = NodePgDatabase<typeof schema>;

type DatabaseState = {
  pool?: Pool;
  db?: UnoDatabase;
};

const globalDatabase = globalThis as typeof globalThis & {
  __unoDatabase?: DatabaseState;
};

const state = globalDatabase.__unoDatabase ?? {};

if (process.env.NODE_ENV !== "production") {
  globalDatabase.__unoDatabase = state;
}

function databaseUrl(): string {
  const value = process.env.DATABASE_URL;

  if (!value) {
    throw new Error("DATABASE_URL is required when the database is used");
  }

  return value;
}

const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
const IDLE_TRANSACTION_TIMEOUT_MS = 120_000;
const SILENCE_MARGIN_MS = 15_000;

/** `DATABASE_STATEMENT_TIMEOUT_MS=0` turns every database deadline off (migrations). */
function statementTimeoutMs(): number {
  const raw = process.env.DATABASE_STATEMENT_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_STATEMENT_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_STATEMENT_TIMEOUT_MS;
}

/**
 * The server-side statement timeout cannot help when the server is unreachable
 * but the socket is still open. A connection silent for longer than any allowed
 * statement is destroyed: its queries reject and the pool opens another one.
 */
function guardConnection(client: PoolClient, silenceMs: number): void {
  // Without a listener, losing a connection that is in use ends the process.
  client.on("error", (error) => logFailure("database.connection_lost", error));
  if (silenceMs <= 0) return;
  const stream = (client as unknown as {
    connection?: { stream?: { setTimeout?(ms: number, callback: () => void): void; destroy(error: Error): void } };
  }).connection?.stream;
  stream?.setTimeout?.(silenceMs, () => {
    stream.destroy(Object.assign(new Error("Database connection is silent"), { code: "database_silent" }));
  });
}

export function createDatabasePool(connectionString: string, max: number, statementTimeout = statementTimeoutMs(), silenceMs = statementTimeout > 0 ? statementTimeout + SILENCE_MARGIN_MS : 0): Pool {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
    ...(statementTimeout > 0 ? {
      statement_timeout: statementTimeout,
      idle_in_transaction_session_timeout: IDLE_TRANSACTION_TIMEOUT_MS,
    } : {}),
    allowExitOnIdle: process.env.NODE_ENV !== "production",
  });
  pool.on("connect", (client) => guardConnection(client, silenceMs));
  pool.on("error", (error) => logFailure("database.idle_connection_lost", error));
  return pool;
}

/**
 * Returns the shared Drizzle client. Environment validation and pool creation
 * are intentionally deferred until the first query path calls this function,
 * so static Next.js builds can import database-backed modules without secrets.
 */
export function getDb(): UnoDatabase {
  if (state.db) return state.db;

  const configuredMax = Number.parseInt(process.env.DATABASE_POOL_MAX ?? "10", 10);
  const max = Number.isInteger(configuredMax) && configuredMax > 0 ? configuredMax : 10;

  state.pool = createDatabasePool(databaseUrl(), max);
  state.db = drizzle(state.pool, { schema });

  return state.db;
}

export async function closeDb(): Promise<void> {
  if (!state.pool) return;

  await state.pool.end();
  state.pool = undefined;
  state.db = undefined;
}

export type { UnoDatabase };
export * from "./schema";
