import { requestStoreScope,requestContext,RequestScopeError } from "@/lib/auth/context";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * POST /api/web-references/search: the stash MCP server's search_web_references. Only a live chat run may call it
 * (x-stash-agent-run), at most MAKER_RUN_CAPS.webSearches times. Body { q, limit?, source?, award?, tags?, color?,
 * technology?, kind? }; answers the public WebRefSet. Awwwards: one listing page per call; the filters pick the listing
 * URL and check its cards, and free text never reaches a URL. Inspo: the local catalogue, no network at all.
 */
import { WEB_REFERENCE_TOOL_INPUTS } from "@stash/schema";
import { agentRunOf, AgentHttpError } from "@/agent-server/errors";
import { readAuthConfig } from "@/lib/auth/config";
import { liveRun,liveRunForContext } from "@/agent-server/state";
import { searchWebReferences } from "@/maker/web-refs/service";
import { takeRunSearch, webRefError } from "@/maker/web-refs/route-kit";
import { badInput, guarded, readJson, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";

async function handlePOST(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  try {
    const runId = agentRunOf(req);
    if (!runId || !liveRun(runId)) {if(readAuthConfig().mode==="google")throw new RequestScopeError(403);throw new AgentHttpError(403, "only a live agent run may search web references");}
    const parsed = WEB_REFERENCE_TOOL_INPUTS.search_web_references.safeParse(await readJson(req, 4 * 1024));
    if (!parsed.success) return badInput(parsed.error.issues);
    const scope=requestStoreScope(req);
    if(readAuthConfig().mode==="google"){
      const actor=requestContext(req);
      if(actor.credentialKind!=="run"||!liveRunForContext(actor))throw new RequestScopeError(403);
    }
    takeRunSearch(runId);
    // The set writer calls its clock immediately before the synchronous persistence step. Recheck then too.
    const deps=readAuthConfig().mode==="google"?{now:()=>{
      const actor=requestContext(req);
      if(actor.credentialKind!=="run"||!liveRunForContext(actor))throw new RequestScopeError(403);
      return new Date();
    }}:undefined;
    const set = await searchWebReferences(parsed.data,scope,deps);
    return Response.json(set, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return webRefError(e);
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/web-references/search", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/web-references/search");
