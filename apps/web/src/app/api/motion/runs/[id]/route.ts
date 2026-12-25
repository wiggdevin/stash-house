import { motionRunStatus, stopMotionRun } from "@/agent-server/motion/runner";
import { apiRoute, notFound, requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/motion/runs/[id]";
type Ctx = { params: Promise<{ id: string }> };
const headers = { "cache-control": "no-store" };
export const GET = apiRoute(path, "GET", async (req, { params }: Ctx) => {
  const found = motionRunStatus(requestStoreScope(req), (await params).id);
  return found ? Response.json(found, { headers }) : notFound("motion run not found");
});
/** Stops the run. 200: its processes are gone and it is closed. 202: it was told to stop, and `report.pending` says what is still there. */
export const DELETE = apiRoute(path, "DELETE", async (req, { params }: Ctx) => {
  const { id } = await params, scope = requestStoreScope(req);
  const gone = await stopMotionRun(scope, id), found = motionRunStatus(scope, id);
  return found ? Response.json(found, { status: gone ? 200 : 202, headers }) : notFound("motion run not found");
});
export const OPTIONS = scopedOptions(path);
