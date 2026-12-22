import { countInsights, hasItemInsightsSchema, LIBRARY_INSIGHT_SCOPE } from "@stash/data";
import { InsightsStatusResponseSchema } from "@stash/schema";
import { apiRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { insightsCatchUp, insightsEnabled } from "@/insights-server/env";
import { modelState } from "@/insights-server/ollama";
import { workerRunning } from "@/insights-server/worker";

/** What the UI needs to say how far analysis has got: counts for this workspace and the shared library. */
const path = "/api/insights/status";
const NONE = { pending: 0, ready: 0, partial: 0, failed: 0, unsupported: 0, total: 0 };
export const GET = apiRoute(path, "GET", (req) => {
  const store = storeOf(req);
  return store.withInsights((db) => {
    const available = hasItemInsightsSchema(db);
    return Response.json(InsightsStatusResponseSchema.parse({
      available,
      worker: { enabled: insightsEnabled(), catchUp: insightsCatchUp(), running: workerRunning() },
      model: modelState(),
      items: available ? countInsights(db, store.scope.workspaceId) : NONE,
      library: available ? countInsights(db, LIBRARY_INSIGHT_SCOPE) : NONE,
    }), { headers: { "cache-control": "no-store" } });
  });
});
export const OPTIONS = scopedOptions(path);
