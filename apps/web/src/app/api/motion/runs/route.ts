import { MotionRunRequestSchema } from "@stash/schema";
import { errorResponse } from "@/agent-server/errors";
import { motionErrorResponse } from "@/agent-server/motion/calls";
import { startMotionRun } from "@/agent-server/motion/runner";
import { jsonRoute, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { privateRequestOrigin } from "@/lib/auth/config";

export const dynamic = "force-dynamic";
const path = "/api/motion/runs";
export const POST = jsonRoute(path, "POST", MotionRunRequestSchema, (data, req) => {
  try { return Response.json({ runId: startMotionRun(requestStoreScope(req), data, { apiBase: privateRequestOrigin(req) }).runId }, { status: 202, headers: { "cache-control": "no-store" } }); }
  catch (e) { return motionErrorResponse(e) ?? errorResponse(e); }
}, 64 * 1024);
export const OPTIONS = scopedOptions(path);
