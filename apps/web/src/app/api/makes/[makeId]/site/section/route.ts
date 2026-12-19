import { SiteSectionRebuildInputSchema } from "@stash/schema";
import { requestStoreScope, scopedOptions, siteAuthorizeItems, siteJsonRoute } from "@/lib/api-kit";
import { rebuildSectionRev } from "@/maker/site/service";

export const dynamic = "force-dynamic";
const path = "/api/makes/[makeId]/site/section";
export const POST = siteJsonRoute(path, SiteSectionRebuildInputSchema, async (req, makeId, data) =>
  Response.json(await rebuildSectionRev(requestStoreScope(req), makeId, data, siteAuthorizeItems(req))), true,
);
export const OPTIONS = scopedOptions(path);
