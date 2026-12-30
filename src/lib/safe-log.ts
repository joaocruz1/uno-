/**
 * Failure logging that cannot leak. Drivers put SQL, bound parameters, hosts
 * and object keys in `message`, so only the error class and its code are
 * written, never the message or the stack.
 */
type LogValue = string | number | boolean | null | undefined;
export type LogFields = Record<string, LogValue>;

const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
const REPEAT_WINDOW_MS = 60_000;
const MAX_TRACKED = 200;

const repeated = new Map<string, { since: number; suppressed: number }>();

function token(value: unknown): string | undefined {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && SAFE_TOKEN.test(value) ? value : undefined;
}

export function describeError(error: unknown): { error: string; code?: string; cause?: string } {
  if (typeof error !== "object" || error === null) return { error: "unknown" };
  const candidate = error as { name?: unknown; code?: unknown; cause?: unknown };
  const cause = candidate.cause as { name?: unknown; code?: unknown } | undefined;
  const code = token(candidate.code);
  const causeName = cause && typeof cause === "object" ? token(cause.code) ?? token(cause.name) : undefined;
  return {
    error: token(candidate.name) ?? "unknown",
    ...(code ? { code } : {}),
    ...(causeName ? { cause: causeName } : {}),
  };
}

export function logEvent(event: string, fields: LogFields = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

/**
 * One line per failure. The same event and error repeated within a minute is
 * counted instead of written, so a dead dependency does not flood the log.
 */
export function logFailure(event: string, error: unknown, fields: LogFields = {}, now = Date.now()): void {
  const described = describeError(error);
  const key = `${event}|${described.error}|${described.code ?? ""}|${described.cause ?? ""}`;
  const previous = repeated.get(key);
  if (previous && now - previous.since < REPEAT_WINDOW_MS) {
    previous.suppressed += 1;
    return;
  }
  if (repeated.size >= MAX_TRACKED) repeated.clear();
  repeated.set(key, { since: now, suppressed: 0 });
  console.error(JSON.stringify({
    event,
    ...described,
    ...fields,
    ...(previous?.suppressed ? { repeated: previous.suppressed } : {}),
  }));
}

/** Tests only. */
export function resetFailureLog(): void {
  repeated.clear();
}
