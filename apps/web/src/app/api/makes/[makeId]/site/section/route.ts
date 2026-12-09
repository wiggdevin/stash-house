import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST SiteSectionRebuildInput: replace one keyed section of the current rev (rebuild_site_section). Every other
 * section keeps its bytes; media refs in the new HTML are checked against the agent run's allowed set. Answers
 * SiteWriteResponse; 409 { rev } on a stale rev; 404 when the key is not in the site. Owner: Maker-D.
 */
import { specMediaRefs } from "@stash/maker/site";
import { SiteSectionRebuildInputSchema } from "@stash/schema";
import { badInput, readJson } from "@/library/server/http";
import { checkSiteRunItems, siteRoute } from "@/maker/site/route-kit";
import { rebuildSectionRev } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const POST = siteRoute(async (req, makeId) => {
  const parsed = SiteSectionRebuildInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const input = parsed.data;
  const refs = specMediaRefs({ title: "x", lang: "en", palette: [], fontItemIds: [], pages: [{ path: "index", title: "x", sections: [{ name: "x", html: input.html }] }], mode: "static" });
  await checkSiteRunItems(req, refs.map((r) => r.itemId));
  return Response.json(await rebuildSectionRev(requestStoreScope(req), makeId, input));
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/site/section", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/section");
