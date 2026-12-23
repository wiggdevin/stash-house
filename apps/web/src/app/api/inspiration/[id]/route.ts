import { AGENT_RUN_HEADER, AgentHttpError, errorResponse } from "@/agent-server/errors";
import { deleteInspiration, getInspiration } from "@/inspiration/server/service";
import { apiRoute, notFound, requestStoreScope, safeDecode, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/inspiration/[id]";
type Ctx = { params: Promise<{ id: string }> };
export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  try { return Response.json(getInspiration(requestStoreScope(req), safeDecode((await ctx.params).id)), { headers: { "cache-control": "no-store" } }); }
  catch (e) { return errorResponse(e); }
});
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  if (req.headers.has(AGENT_RUN_HEADER)) return errorResponse(new AgentHttpError(403, "only a person can delete a collection"));
  return deleteInspiration(requestStoreScope(req), safeDecode((await ctx.params).id)) ? Response.json({ deleted: true }) : notFound("unknown collection");
});
export const OPTIONS = scopedOptions(path);
