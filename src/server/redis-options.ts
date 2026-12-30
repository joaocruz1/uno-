import type { RedisOptions } from "ioredis";

/**
 * A connection can stay open and never answer again (network path lost, host
 * paused). ioredis then waits forever: `maxRetriesPerRequest` and
 * `connectTimeout` only act on closed or opening sockets. `socketTimeout` drops
 * a connection that owes an answer and stays silent, which makes the client
 * reconnect and resend.
 *
 * It must be longer than the longest blocking command: BullMQ blocks for up to
 * 10 s waiting for a job.
 */
export const CONSUMER_SOCKET_TIMEOUT_MS = 20_000;
/** Deadline of one non-blocking command, whatever the state of the connection. */
export const COMMAND_TIMEOUT_MS = 5_000;

/** BullMQ worker connection. No per-command deadline: it runs blocking reads. */
export function consumerRedisOptions(): RedisOptions {
  return {
    lazyConnect: true,
    enableReadyCheck: true,
    maxRetriesPerRequest: null,
    connectTimeout: 10_000,
    socketTimeout: CONSUMER_SOCKET_TIMEOUT_MS,
  };
}

/** BullMQ producer connection, used inside HTTP requests and the outbox. */
export function producerRedisOptions(): RedisOptions {
  return {
    lazyConnect: true,
    enableReadyCheck: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
    socketTimeout: COMMAND_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
  };
}

/** Rate limits, capacity and authentication storage. */
export function sharedRedisOptions(): RedisOptions {
  return {
    lazyConnect: true,
    enableReadyCheck: true,
    maxRetriesPerRequest: 2,
    connectTimeout: 10_000,
    socketTimeout: COMMAND_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
  };
}
