/**
 * GET|POST /ingest/<endpoint>: first-party PostHog ingest (owner: telemetry N7). Forwards a fixed set of endpoints
 * to STASH_POSTHOG_HOST (lib/telemetry/ingest.ts). 404 when telemetry is off. Same access as a page: the proxy and
 * the route policy refuse a wrong host, a signed-out Google caller and a foreign Origin.
 */
import { scopedRoute } from "@/lib/auth/route-boundary";
import { guarded, rejectForeignCaller } from "@/library/server/http";
import { readTelemetryConfig } from "@/lib/telemetry/config";
import { forwardIngest } from "@/lib/telemetry/ingest";

const ROUTE = "/ingest/[...path]";
type Ctx = { params: Promise<{ path: string[] }> };
const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const off = () => new Response(null, { status: 404, headers: NO_STORE });

async function handle(req: Request, ctx: Ctx): Promise<Response> {
  const cfg = readTelemetryConfig();
  if (!cfg) return off();
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  return forwardIngest(req, (await ctx.params).path, cfg);
}

const scopedGET = scopedRoute(ROUTE, "GET", guarded(handle));
export { scopedGET as GET };

const scopedPOST = scopedRoute(ROUTE, "POST", guarded(handle));
export { scopedPOST as POST };

// Same-origin posthog-js never preflights. Off: 404 like the other verbs.
export const OPTIONS = scopedRoute(ROUTE, "OPTIONS", () =>
  readTelemetryConfig() ? new Response(null, { status: 204, headers: { ...NO_STORE, allow: "GET, OPTIONS, POST" } }) : off());
