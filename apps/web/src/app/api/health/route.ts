import { storesReady } from "@stash/data";
import { HEALTH_PATH, localHealthCheck } from "@/lib/auth/local-health";
import { scopedOptions, scopedSyncRoute } from "@/lib/auth/route-boundary";

export const dynamic = "force-dynamic";

// Anyone but the local check is refused as on any other route, a signed-in owner included.
const refuse = scopedSyncRoute(HEALTH_PATH, "GET", () => Response.json({ error: "forbidden" }, { status: 403 }));

/** Ready or not ready, for the switch tool. The body never says more: no reason, path, count, user or version. */
export function GET(req: Request): Response {
  if (!localHealthCheck(req)) return refuse(req);
  const ready = storesReady();
  return Response.json({ ready }, { status: ready ? 200 : 503, headers: { "cache-control": "private, no-store" } });
}
export const OPTIONS = scopedOptions(HEALTH_PATH);
