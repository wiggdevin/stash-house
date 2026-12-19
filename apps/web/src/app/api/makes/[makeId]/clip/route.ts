import { SaveClipInputSchema } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";
import { parseJson, requestStoreScope, scopedOptions, scopedRoute } from "@/lib/api-kit";
import { agentRun, checkAgentSources, clipRoute, timelineItemIds } from "@/maker/clip/server/route-kit";
import { clipState, loadClipMake, makeStore, resolveSources } from "@/maker/clip/server/state";

const path = "/api/makes/[makeId]/clip";
export const GET = scopedRoute(path, "GET", clipRoute(async (req, makeId) => { const s = requestStoreScope(req); return Response.json(clipState(s, loadClipMake(s, makeId))); }));
export const PUT = scopedRoute(path, "PUT", clipRoute(async (req, makeId) => {
  const run = agentRun(req), body = await parseJson(req, SaveClipInputSchema);
  if (!body.ok) return body.res;
  const scope = requestStoreScope(req), make = loadClipMake(scope, makeId), { rev, timeline } = body.data;
  if (run) {
    await checkAgentSources(run, timelineItemIds(timeline));
    const { problems } = resolveSources(scope, timeline);
    if (problems.length) throw new AgentHttpError(422, `source ${problems[0]!.itemId} cannot go in a clip: ${problems[0]!.reason}`, null, { problems });
  }
  return Response.json(clipState(scope, makeStore(scope).update(make.id, { spec: { ...(make.spec ?? {}), timeline } }, { expectRev: rev, bumpRev: true })));
}));
export const OPTIONS = scopedOptions(path);
