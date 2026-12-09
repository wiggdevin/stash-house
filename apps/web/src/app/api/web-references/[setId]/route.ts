import { requestStoreScope } from "@/lib/auth/context";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** GET /api/web-references/:setId: one search's results for the chat grid (no internal paths). */
import { WEB_REF_SET_ID } from "@stash/schema";
import { getWebRefSet } from "@/maker/web-refs/service";
import { guarded, notFound, rejectForeignCaller, safeDecode } from "@/library/server/http";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ setId: string }> };

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const setId = safeDecode((await ctx.params).setId);
  const set = WEB_REF_SET_ID.test(setId) ? getWebRefSet(setId,requestStoreScope(req)) : null;
  if (!set) return notFound("unknown result set");
  return Response.json(set, { headers: { "cache-control": "no-store" } });
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/web-references/[setId]", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/web-references/[setId]");
