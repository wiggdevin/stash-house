import { MotionRenderRefSchema } from "@stash/schema";
import { requestStoreScope, scopedOptions, scopedRoute } from "@/lib/api-kit";
import { motionOutput } from "@/maker/motion/server/output";
import { agentRun, clipRoute } from "@/maker/clip/server/route-kit";
import { sweepStaleJobs } from "@/maker/clip/server/jobs";
import { ownOrigin } from "@/library/server/export/errors";
import { refuseBody } from "@/library/server/http";
import { cancelMotionRender, loadMotionMake, motionState, startMotionRender } from "@/maker/motion/server/jobs";

const path = "/api/makes/[makeId]/motion/render";
export const POST = scopedRoute(path, "POST", clipRoute(async (req, makeId) => {
  agentRun(req);
  const scope = requestStoreScope(req), make = loadMotionMake(scope, makeId), refused = await refuseBody(req);
  if (refused) return refused;
  const job = await startMotionRender(scope, make, ownOrigin(req));
  return Response.json({ ...motionState(scope, loadMotionMake(scope, makeId)), job }, { status: 202 });
}));
export const GET = scopedRoute(path, "GET", clipRoute(async (req, makeId) => {
  const scope = requestStoreScope(req), q = new URL(req.url).searchParams;
  if (q.has("jobId") || q.has("canvasId")) {
    const ref = MotionRenderRefSchema.safeParse({ makeId, jobId: q.get("jobId") }), canvasId = q.get("canvasId");
    const output = ref.success && canvasId && motionOutput(scope, canvasId, ref.data);
    return output ? Response.json({ output }) : Response.json({ error: "MP4 unavailable" }, { status: 404 });
  }
  sweepStaleJobs(scope);
  return Response.json(motionState(scope, loadMotionMake(scope, makeId)));
}));
export const DELETE = scopedRoute(path, "DELETE", clipRoute(async (req, makeId) => {
  const scope = requestStoreScope(req), make = loadMotionMake(scope, makeId);
  return cancelMotionRender(make.id, scope) ? Response.json(motionState(scope, make)) : Response.json({ error: "no render is running for this motion graphic" }, { status: 409 });
}));
export const OPTIONS = scopedOptions(path);
