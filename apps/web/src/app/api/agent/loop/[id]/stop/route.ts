import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/agent/loop/:id/stop (Spec 2B): stop a design loop of the caller. Every seat run is stopped; the canvas stays
 * held until no seat process is left, and the loop's stream then ends with loop_done {status: "stopped"}. Answers
 * { stopped: true }, or 404 for a loop that is not running. The same origin and Host checks as the chat. Owner: Agent-A.
 */
import { stopLoop } from "@/agent-server/loop";
import { guarded, notFound, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";

const ID_RE = /^l_[0-9a-f]{32}$/;
type Ctx = { params: Promise<{ id: string }> };

async function handlePOST(req: Request, { params }: Ctx) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  const { id } = await params;
  if (!ID_RE.test(id) || !stopLoop(requestStoreScope(req), id)) return notFound("design loop not found");
  return Response.json({ stopped: true }, { headers: { "cache-control": "no-store" } });
}

const POST = guarded(handlePOST);
const scopedPOST = scopedRoute("/api/agent/loop/[id]/stop", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/agent/loop/[id]/stop");
