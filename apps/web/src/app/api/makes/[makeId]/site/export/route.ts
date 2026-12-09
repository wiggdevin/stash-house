import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST SiteExportInput: writes a self-contained folder (pages, styles.css, used media; no preview script) under
 * makePath(makeId, "export/site-r<rev>"). Answers SiteExportResponse. Owner: Maker-D.
 */
import { SiteExportInputSchema } from "@stash/schema";
import { badInput, isJsonRequest, readJson } from "@/library/server/http";
import { siteRoute } from "@/maker/site/route-kit";
import { exportSiteRev } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const POST = siteRoute(async (req, makeId) => {
  // An empty body means "the current rev".
  // A body that is not declared application/json is refused, not read as {} (audit 2026-12-09 #137).
  if (!isJsonRequest(req) && req.headers.get("content-type") && req.headers.get("content-length") !== "0") {
    return Response.json({ error: "send application/json (or no body)" }, { status: 415 });
  }
  const raw = isJsonRequest(req) ? await readJson(req) : null;
  const parsed = SiteExportInputSchema.safeParse(raw ?? {});
  if (!parsed.success || (isJsonRequest(req) && raw === null)) return badInput(parsed.success ? "body is not JSON" : parsed.error.issues);
  return Response.json(await exportSiteRev(makeId, parsed.data.rev, scopedStore(requestStoreScope(req))));
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/site/export", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/export");
