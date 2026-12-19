import { WEB_REF_SET_ID } from "@stash/schema";
import { requestStoreScope } from "@/lib/auth/context";
import { apiRoute, scopedOptions } from "@/lib/api-kit";
import { getWebRefSet } from "@/maker/web-refs/service";
import { notFound, safeDecode } from "@/library/server/http";

export const dynamic = "force-dynamic";
const path = "/api/web-references/[setId]";
export const GET = apiRoute(path, "GET", async (req, ctx: { params: Promise<{ setId: string }> }) => {
  const setId = safeDecode((await ctx.params).setId);
  const set = WEB_REF_SET_ID.test(setId) ? getWebRefSet(setId, requestStoreScope(req)) : null;
  return set ? Response.json(set, { headers: { "cache-control": "no-store" } }) : notFound("unknown result set");
});
export const OPTIONS = scopedOptions(path);
