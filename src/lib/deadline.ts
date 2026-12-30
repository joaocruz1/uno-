export class DeadlineExceededError extends Error {
  readonly code = "deadline_exceeded";

  constructor(readonly operation: string) {
    super(`Deadline exceeded: ${operation}`);
    this.name = "DeadlineExceededError";
  }
}

/**
 * Settles within `timeoutMs` whatever the operation does. The signal lets the
 * operation stop its own work; one that ignores it is abandoned, never awaited.
 */
export async function withDeadline<T>(
  operation: string,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
  external?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let onExternalAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      const stop = (reason: unknown) => {
        reject(reason);
        controller.abort(reason);
      };
      if (external?.aborted) {
        stop(external.reason);
        return;
      }
      onExternalAbort = () => stop(external?.reason);
      external?.addEventListener("abort", onExternalAbort, { once: true });
      timer = setTimeout(() => stop(new DeadlineExceededError(operation)), timeoutMs);
      work(controller.signal).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    if (onExternalAbort) external?.removeEventListener("abort", onExternalAbort);
  }
}
