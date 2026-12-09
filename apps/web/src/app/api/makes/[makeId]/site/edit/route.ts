import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST SiteEditInput: parse5 edits by data-stash-id against `rev`, one source range per edit, one new rev per call.
 * Answers SiteWriteResponse; 409 { rev } on a stale rev; 404/400 when an edit does not apply. Owner: Maker-D.
 */
import { SiteEditInputSchema } from "@stash/schema";
import { badInput, readJson } from "@/library/server/http";
import { getStore as scopedStore } from "@stash/data";
import { checkSiteRunItems, siteRoute } from "@/maker/site/route-kit";
import { editSiteRev, targetedWriteItems } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const POST = siteRoute(async (req, makeId) => {
  const parsed = SiteEditInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  // An edit adds no media; a bound file that is gone or a font the rev does not bind is read again only once allowed
  // (S3b-1 rulings 4 and 5). The run's liveness is checked on every edit, also when nothing needs allowing.
  const authorized = targetedWriteItems(makeId, parsed.data.rev, scopedStore(requestStoreScope(req)), []);
  await checkSiteRunItems(req, authorized);
  return Response.json(await editSiteRev(requestStoreScope(req), makeId, parsed.data, { authorized }));
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/site/edit", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/edit");
