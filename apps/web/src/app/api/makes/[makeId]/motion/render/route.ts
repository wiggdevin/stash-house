import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * Motion render (M2). POST: render the make's motion frame as it is now to an H.264 MP4 (202 with the queued job; 429
 * while any render runs, 503 without ffmpeg or the canvas, 404 when the frame is gone). GET: the latest job, the newest
 * MP4 and the frame fingerprint stored with it (`MotionRenderState`). DELETE: cancel the running render.
 * Caller check and error mapping as the clip routes.
 */
import { MotionRenderRefSchema } from "@stash/schema";
import { motionOutput } from "@/maker/motion/server/output";
import { agentRun, clipRoute } from "@/maker/clip/server/route-kit";
import { sweepStaleJobs } from "@/maker/clip/server/jobs";
import { ownOrigin } from "@/library/server/export/errors";
import { refuseBody } from "@/library/server/http";
import { cancelMotionRender, loadMotionMake, motionState, startMotionRender } from "@/maker/motion/server/jobs";

const POST = clipRoute(async (req, makeId) => {
  // An agent's call must come from a live run (403 otherwise); a motion frame reads no library items to check.
  agentRun(req);
  const make = loadMotionMake(requestStoreScope(req), makeId);
  const refused = await refuseBody(req);
  if (refused) return refused;
  const job = await startMotionRender(requestStoreScope(req), make, ownOrigin(req));
  return Response.json({ ...motionState(requestStoreScope(req), loadMotionMake(requestStoreScope(req), makeId)), job }, { status: 202 });
});

const GET = clipRoute(async (req, makeId) => {
  const scope = requestStoreScope(req);
  const query = new URL(req.url).searchParams;
  if (query.has("jobId") || query.has("canvasId")) {
    const ref = MotionRenderRefSchema.safeParse({ makeId, jobId: query.get("jobId") });
    const canvasId = query.get("canvasId");
    const output = ref.success && canvasId && motionOutput(scope, canvasId, ref.data);
    return output ? Response.json({ output }) : Response.json({ error: "MP4 unavailable" }, { status: 404 });
  }
  sweepStaleJobs(scope);
  return Response.json(motionState(scope, loadMotionMake(scope, makeId)));
});

const DELETE = clipRoute(async (_req, makeId) => {
  const make = loadMotionMake(requestStoreScope(_req), makeId);
  if (!cancelMotionRender(make.id, requestStoreScope(_req))) return Response.json({ error: "no render is running for this motion graphic" }, { status: 409 });
  return Response.json(motionState(requestStoreScope(_req), make));
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/motion/render", "POST", POST);
export { scopedPOST as POST };

const scopedGET = scopedRoute("/api/makes/[makeId]/motion/render", "GET", GET);
export { scopedGET as GET };

const scopedDELETE = scopedRoute("/api/makes/[makeId]/motion/render", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/motion/render");
