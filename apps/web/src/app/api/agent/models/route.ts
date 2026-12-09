import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * GET /api/agent/models: the chat model registry with a live `available` flag and reason per model
 * (agent-server/models.ts). Owner: Agent-A.
 */
import { agentModels } from "@/agent-server/models";
import { guarded, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  return Response.json({ models: agentModels() }, { headers: { "cache-control": "no-store" } });
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/agent/models", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/agent/models");
