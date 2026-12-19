import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/web-references/:setId/:index/save: the user's "Save to library" click. Saves one result as a site-template
 * item (screenshot cover, palette, technologies, reference-only rights). An agent run may never call it (403): the
 * model can search, only a person saves. Idempotent: 200 with the existing item when the result was saved before.
 */
import { AGENT_RUN_HEADER, AgentHttpError } from "@/agent-server/errors";
import { resultParams, webRefError } from "@/maker/web-refs/route-kit";
import { saveWebReference } from "@/maker/web-refs/service";
import { guarded, rejectForeignCaller, safeDecode } from "@/library/server/http";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ setId: string; index: string }> };

async function handlePOST(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  try {
    if (req.headers.has(AGENT_RUN_HEADER)) throw new AgentHttpError(403, "only a person can save web references");
    const p = await ctx.params;
    const { setId, index } = resultParams(safeDecode(p.setId), safeDecode(p.index));
    const out = await saveWebReference(requestStoreScope(req), setId, index);
    return Response.json(out, { status: out.already ? 200 : 201 });
  } catch (e) {
    return webRefError(e);
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/web-references/[setId]/[index]/save", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/web-references/[setId]/[index]/save");
