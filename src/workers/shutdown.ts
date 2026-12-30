import { withDeadline } from "@/lib/deadline";
import { logFailure } from "@/lib/safe-log";

type Closer = { name: string; close(): Promise<unknown> };

/**
 * Closes the running workers together and then what they share, never taking
 * longer than `timeoutMs` in total. Work cut short is recovered by its lease.
 */
export async function closeAll(workers: Closer[], shared: Closer[], timeoutMs: number): Promise<void> {
  const settle = (closers: Closer[]) => Promise.all(closers.map(({ name, close }) =>
    Promise.resolve().then(close).catch((error) => logFailure("worker.close_failed", error, { part: name }))));
  await withDeadline("worker.shutdown", timeoutMs, async () => {
    await settle(workers);
    await settle(shared);
  }).catch((error) => logFailure("worker.shutdown_incomplete", error));
}
