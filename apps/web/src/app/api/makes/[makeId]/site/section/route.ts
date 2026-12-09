import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST SiteSectionRebuildInput: replace one keyed section of the current rev (rebuild_site_section). Every other
 * section keeps its bytes; media refs in the new HTML are checked against the agent run's allowed set. Answers
 * SiteWriteResponse; 409 { rev } on a stale rev; 404 when the key is not in the site. Owner: Maker-D.
 */
import { sectionMediaRefs } from "@stash/maker/site";
import { SiteSectionRebuildInputSchema } from "@stash/schema";
import { badInput, readJson } from "@/library/server/http";
import { checkSiteRunItems, siteRoute } from "@/maker/site/route-kit";
import { getStore as scopedStore } from "@stash/data";
import { rebuildSectionRev, targetedWriteItems } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const POST = siteRoute(async (req, makeId) => {
  const parsed = SiteSectionRebuildInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const input = parsed.data;
  // Each use with its slot: a ref bound only as an image is not bound as a video (fix batch, BLOCK 3).
  const refs = sectionMediaRefs(input.html).uses;
  // Only refs not bound at the rev the caller read, bound files that are gone and unbound fonts need the run's
  // permission (S3b-1 decision 5, rulings 4 and 5); the service resolves nothing else.
  const authorized = targetedWriteItems(makeId, input.rev, scopedStore(requestStoreScope(req)), refs);
  await checkSiteRunItems(req, authorized);
  return Response.json(await rebuildSectionRev(requestStoreScope(req), makeId, input, { authorized }));
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/site/section", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/section");
