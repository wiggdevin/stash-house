import { errorResponse } from "@/agent-server/errors";
import { apiRoute, requestStoreScope, safeDecode, scopedOptions } from "@/lib/api-kit";
import { refuseAgent } from "@/restyle/server/http";
import { deleteRestyle, getRestyle } from "@/restyle/server/service";

export const dynamic = "force-dynamic";
const path = "/api/restyle/[id]", noStore = { "cache-control": "no-store" };
type Ctx = { params: Promise<{ id: string }> };
export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  try { return Response.json({ set: getRestyle(requestStoreScope(req), safeDecode((await ctx.params).id)) }, { headers: noStore }); }
  catch (e) { return errorResponse(e); }
});
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  try { refuseAgent(req); return Response.json(deleteRestyle(requestStoreScope(req), safeDecode((await ctx.params).id)), { headers: noStore }); }
  catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
