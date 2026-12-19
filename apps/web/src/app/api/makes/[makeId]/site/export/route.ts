import { getStore } from "@stash/data";
import { SiteExportInputSchema } from "@stash/schema";
import { requestStoreScope } from "@/lib/auth/context";
import { scopedOptions, scopedRoute } from "@/lib/api-kit";
import { badInput, isJsonRequest, readJson } from "@/library/server/http";
import { siteRoute } from "@/maker/site/route-kit";
import { exportSiteRev } from "@/maker/site/service";

export const dynamic = "force-dynamic";
const path = "/api/makes/[makeId]/site/export";
export const POST = scopedRoute(path, "POST", siteRoute(async (req, makeId) => {
  if (!isJsonRequest(req) && req.headers.get("content-type") && req.headers.get("content-length") !== "0") {
    return Response.json({ error: "send application/json (or no body)" }, { status: 415 });
  }
  const raw = isJsonRequest(req) ? await readJson(req) : null;
  const parsed = SiteExportInputSchema.safeParse(raw ?? {});
  if (!parsed.success || (isJsonRequest(req) && raw === null)) return badInput(parsed.success ? "body is not JSON" : parsed.error.issues);
  return Response.json(await exportSiteRev(makeId, parsed.data.rev, getStore(requestStoreScope(req))));
}));
export const OPTIONS = scopedOptions(path);
