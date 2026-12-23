import { AGENT_RUN_HEADER, AgentHttpError, errorResponse } from "@/agent-server/errors";
import { resultIndex } from "@/inspiration/server/params";
import { saveInspiration } from "@/inspiration/server/service";
import { apiRoute, requestStoreScope, safeDecode, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/inspiration/[id]/[index]/save";
export const POST = apiRoute(path, "POST", async (req, ctx: { params: Promise<{ id: string; index: string }> }) => {
  try {
    if (req.headers.has(AGENT_RUN_HEADER)) throw new AgentHttpError(403, "only a person can save from a collection");
    const p = await ctx.params, out = await saveInspiration(requestStoreScope(req), safeDecode(p.id), resultIndex(p.index));
    return Response.json(out, { status: out.already ? 200 : 201 });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
