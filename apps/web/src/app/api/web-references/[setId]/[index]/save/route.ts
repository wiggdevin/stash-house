import { AGENT_RUN_HEADER, AgentHttpError } from "@/agent-server/errors";
import { apiRoute, requestStoreScope, safeDecode, scopedOptions } from "@/lib/api-kit";
import { resultParams, webRefError } from "@/maker/web-refs/route-kit";
import { saveWebReference } from "@/maker/web-refs/service";

export const dynamic = "force-dynamic";
const path = "/api/web-references/[setId]/[index]/save";
export const POST = apiRoute(path, "POST", async (req, ctx: { params: Promise<{ setId: string; index: string }> }) => {
  try {
    if (req.headers.has(AGENT_RUN_HEADER)) throw new AgentHttpError(403, "only a person can save web references");
    const p = await ctx.params, { setId, index } = resultParams(safeDecode(p.setId), safeDecode(p.index));
    const out = await saveWebReference(requestStoreScope(req), setId, index);
    return Response.json(out, { status: out.already ? 200 : 201 });
  } catch (e) { return webRefError(e); }
});
export const OPTIONS = scopedOptions(path);
