import { SiteEditInputSchema } from "@stash/schema";
import { requestStoreScope, scopedOptions, siteAuthorizeItems, siteJsonRoute } from "@/lib/api-kit";
import { editSiteRev } from "@/maker/site/service";

export const dynamic = "force-dynamic";
const path = "/api/makes/[makeId]/site/edit";
export const POST = siteJsonRoute(path, SiteEditInputSchema, async (req, makeId, data) =>
  Response.json(await editSiteRev(requestStoreScope(req), makeId, data, siteAuthorizeItems(req))), true,
);
export const OPTIONS = scopedOptions(path);
