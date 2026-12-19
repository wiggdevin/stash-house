import { latestRenderJob } from "@stash/data";
import type { RenderStateResponse, StoreScope } from "@stash/schema";
import { z } from "zod";
import { getStore, parseOptionalJson, requestStoreScope, scopedOptions, scopedRoute } from "@/lib/api-kit";
import { agentRun, checkAgentSources, clipRoute, timelineItemIds } from "@/maker/clip/server/route-kit";
import { cancelRender, startRender, sweepStaleJobs } from "@/maker/clip/server/jobs";
import { loadClipMake, newestMp4, timelineOf } from "@/maker/clip/server/state";

const path = "/api/makes/[makeId]/clip/render";
const InputSchema = z.strictObject({ expectRev: z.number().int().nonnegative().optional() });
const state = (scope: StoreScope, makeId: string): RenderStateResponse => { const make = loadClipMake(scope, makeId); return { job: latestRenderJob(getStore(scope), make.id), output: newestMp4(make) }; };

export const POST = scopedRoute(path, "POST", clipRoute(async (req, makeId) => {
  const run = agentRun(req), scope = requestStoreScope(req), make = loadClipMake(scope, makeId), body = await parseOptionalJson(req, InputSchema);
  if (!body.ok) return body.res;
  if (body.data.expectRev !== undefined && body.data.expectRev !== make.rev) return Response.json({ error: "the clip changed since you saved it; reload it before you render" }, { status: 409 });
  const t = timelineOf(make);
  if (run && t) await checkAgentSources(run, timelineItemIds(t));
  return Response.json({ job: startRender(scope, make), output: newestMp4(make) } satisfies RenderStateResponse, { status: 202 });
}));
export const GET = scopedRoute(path, "GET", clipRoute(async (req, makeId) => { const s = requestStoreScope(req); sweepStaleJobs(s); return Response.json(state(s, makeId)); }));
export const DELETE = scopedRoute(path, "DELETE", clipRoute(async (req, makeId) => {
  const s = requestStoreScope(req);
  loadClipMake(s, makeId);
  return cancelRender(makeId, s) ? Response.json(state(s, makeId)) : Response.json({ error: "no render is running for this clip" }, { status: 409 });
}));
export const OPTIONS = scopedOptions(path);
