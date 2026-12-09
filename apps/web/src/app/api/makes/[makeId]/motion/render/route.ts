import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * Motion render (M2). POST: render the make's motion frame as it is now to an H.264 MP4 (202 with the queued job; 429
 * while any render runs, 503 without ffmpeg or the canvas, 404 when the frame is gone). GET: the latest job, the newest
 * MP4 and the frame fingerprint stored with it (`MotionRenderState`). DELETE: cancel the running render.
 * Caller check and error mapping as the clip routes.
 */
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

const GET = clipRoute(async (_req, makeId) => {
  sweepStaleJobs(requestStoreScope(_req));
  return Response.json(motionState(requestStoreScope(_req), loadMotionMake(requestStoreScope(_req), makeId)));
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
