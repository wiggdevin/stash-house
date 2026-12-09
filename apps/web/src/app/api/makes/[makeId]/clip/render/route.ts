import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import type { StoreScope } from "@stash/schema";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST: start an ffmpeg render of the saved timeline (optional body {expectRev}: 409 when the clip moved on; 202 with the queued job; 429 while another render runs, 503
 * without ffmpeg, 422 for an unusable source). GET: the latest job and newest MP4. DELETE: cancel the running render.
 * Owner: Maker-E.
 */
import { getStore, latestRenderJob } from "@stash/data";
import type { RenderStateResponse } from "@stash/schema";
import { z } from "zod";
import { badInput, readOptionalJson } from "@/library/server/http";
import { agentRun, checkAgentSources, clipRoute, timelineItemIds } from "@/maker/clip/server/route-kit";
import { cancelRender, startRender, sweepStaleJobs } from "@/maker/clip/server/jobs";
import { loadClipMake, newestMp4, timelineOf } from "@/maker/clip/server/state";

const InputSchema = z.strictObject({ expectRev: z.number().int().nonnegative().optional() });

const state = (storeScope: StoreScope, makeId: string): RenderStateResponse => {
  const make = loadClipMake(storeScope, makeId);
  return { job: latestRenderJob(getStore(storeScope), make.id), output: newestMp4(make) };
};

const POST = clipRoute(async (req, makeId) => {
  const run = agentRun(req);
  const make = loadClipMake(requestStoreScope(req), makeId);
  // The panel names the rev it just saved; a clip that moved on since then is not the one the user approved (audit #92).
  // Capped and strict (3z W2): no body or {} renders; a bad body is a 400, never ignored.
  const body = await readOptionalJson(req);
  if (!body.ok) return body.res;
  const parsed = InputSchema.safeParse(body.body === undefined ? {} : body.body);
  if (!parsed.success) return badInput(parsed.error.issues);
  if (parsed.data.expectRev !== undefined && parsed.data.expectRev !== make.rev) {
    return Response.json({ error: "the clip changed since you saved it; reload it before you render" }, { status: 409 });
  }
  const t = timelineOf(make);
  if (run && t) await checkAgentSources(run, timelineItemIds(t));
  const job = startRender(requestStoreScope(req), make);
  return Response.json({ job, output: newestMp4(make) } satisfies RenderStateResponse, { status: 202 });
});

const GET = clipRoute(async (_req, makeId) => {
  sweepStaleJobs(requestStoreScope(_req));
  return Response.json(state(requestStoreScope(_req), makeId));
});

const DELETE = clipRoute(async (_req, makeId) => {
  loadClipMake(requestStoreScope(_req), makeId);
  if (!cancelRender(makeId, requestStoreScope(_req))) return Response.json({ error: "no render is running for this clip" }, { status: 409 });
  return Response.json(state(requestStoreScope(_req), makeId));
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/clip/render", "POST", POST);
export { scopedPOST as POST };

const scopedGET = scopedRoute("/api/makes/[makeId]/clip/render", "GET", GET);
export { scopedGET as GET };

const scopedDELETE = scopedRoute("/api/makes/[makeId]/clip/render", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/clip/render");
