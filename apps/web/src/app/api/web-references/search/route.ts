import { WEB_REFERENCE_TOOL_INPUTS } from "@stash/schema";
import { apiRoute, assertGoogleRun, parseJson, requestStoreScope, requireLiveRun, scopedOptions } from "@/lib/api-kit";
import { searchWebReferences } from "@/maker/web-refs/service";
import { takeRunSearch, webRefError } from "@/maker/web-refs/route-kit";

export const dynamic = "force-dynamic";
const path = "/api/web-references/search";
export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const { runId, isGoogle } = requireLiveRun(req, "only a live agent run may search web references");
    const body = await parseJson(req, WEB_REFERENCE_TOOL_INPUTS.search_web_references, 4 * 1024);
    if (!body.ok) return body.res;
    const scope = requestStoreScope(req);
    if (isGoogle) assertGoogleRun(req);
    takeRunSearch(runId);
    const deps = isGoogle ? { now: () => { assertGoogleRun(req); return new Date(); } } : undefined;
    return Response.json(await searchWebReferences(body.data, scope, deps), { headers: { "cache-control": "no-store" } });
  } catch (e) { return webRefError(e); }
});
export const OPTIONS = scopedOptions(path);
