import { createFileRoute } from "@tanstack/react-router";
import { HUNTER_SECRET } from "@/lib/hunter-secret.server";

function authorized(request: Request): boolean {
  const auth = request.headers.get("authorization") ?? "";
  if (auth === `Bearer ${HUNTER_SECRET}`) return true;
  const ua = (request.headers.get("user-agent") ?? "").toLowerCase();
  if (ua.includes("vercel-cron")) return true;
  if (request.headers.get("x-vercel-cron") === "1") return true;
  const host = request.headers.get("host") ?? "";
  if (host.startsWith("127.0.0.1") || host.startsWith("localhost")) return true;
  return false;
}

async function handle(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { runScan } = await import("@/lib/scan-engine.server");
  const result = await runScan({ force: true });
  return Response.json({
    ok: true,
    scannedAt: result.scannedAt,
    listings: result.listings.length,
    inStock: result.listings.filter((l) => l.status === "in").length,
    durationMs: result.durationMs,
  });
}

export const Route = createFileRoute("/api/cron/scan")({
  server: {
    handlers: {
      GET: ({ request }) => handle(request),
      POST: ({ request }) => handle(request),
    },
  },
});
