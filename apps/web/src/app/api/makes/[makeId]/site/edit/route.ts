import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST SiteEditInput: parse5 edits by data-stash-id against `rev`, one source range per edit, one new rev per call.
 * Answers SiteWriteResponse; 409 { rev } on a stale rev; 404/400 when an edit does not apply. Owner: Maker-D.
 */
import { SiteEditInputSchema } from "@stash/schema";
import { badInput, readJson } from "@/library/server/http";
import { checkSiteRunItems, siteRoute } from "@/maker/site/route-kit";
import { editSiteRev } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const POST = siteRoute(async (req, makeId) => {
  const parsed = SiteEditInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  await checkSiteRunItems(req, []);
  return Response.json(await editSiteRev(requestStoreScope(req), makeId, parsed.data, { authorizeItems: async ids => { await checkSiteRunItems(req, ids); await checkSiteRunItems(req, []); } }));
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/site/edit", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/edit");
