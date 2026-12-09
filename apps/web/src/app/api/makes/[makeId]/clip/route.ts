import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET: the clip make's state (timeline, resolved sources, problems, latest render job, newest MP4).
 * PUT: replace the timeline (SaveClipInput). 409 when `rev` is stale. Owner: Maker-E.
 */
import { SaveClipInputSchema } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";
import { badInput, readJson } from "@/library/server/http";
import { agentRun, checkAgentSources, clipRoute, timelineItemIds } from "@/maker/clip/server/route-kit";
import { clipState, loadClipMake, makeStore, resolveSources } from "@/maker/clip/server/state";

const GET = clipRoute(async (_req, makeId) => Response.json(clipState(requestStoreScope(_req), loadClipMake(requestStoreScope(_req), makeId))));

const PUT = clipRoute(async (req, makeId) => {
  const run = agentRun(req);
  const parsed = SaveClipInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const make = loadClipMake(requestStoreScope(req), makeId);
  const { rev, timeline } = parsed.data;
  if (run) {
    await checkAgentSources(run, timelineItemIds(timeline));
    const { problems } = resolveSources(requestStoreScope(req),timeline);
    if (problems.length) throw new AgentHttpError(422, `source ${problems[0]!.itemId} cannot go in a clip: ${problems[0]!.reason}`, null, { problems });
  }
  const next = makeStore(requestStoreScope(req)).update(make.id, { spec: { ...(make.spec ?? {}), timeline } }, { expectRev: rev, bumpRev: true });
  return Response.json(clipState(requestStoreScope(req), next));
});

const scopedGET = scopedRoute("/api/makes/[makeId]/clip", "GET", GET);
export { scopedGET as GET };

const scopedPUT = scopedRoute("/api/makes/[makeId]/clip", "PUT", PUT);
export { scopedPUT as PUT };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/clip");
