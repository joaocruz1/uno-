import { cachedPublicQueueHealth } from "@/server/queue/health";

export const dynamic = "force-dynamic";

/**
 * Liveness: always 200 while the application answers, so a stopped queue never
 * takes the site down with it. `?check=queue` is for an external monitor.
 */
export async function GET(request: Request): Promise<Response> {
  const queue = await cachedPublicQueueHealth();
  const failing = queue.status === "stalled" || queue.status === "unknown";
  const checkQueue = new URL(request.url).searchParams.get("check") === "queue";
  return Response.json(
    { status: "ok", service: "uno", version: "0.1.0", queue },
    { status: checkQueue && failing ? 503 : 200, headers: { "cache-control": "no-store" } },
  );
}
