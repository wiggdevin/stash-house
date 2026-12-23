import { CollectInspirationInputSchema } from "@stash/schema";
import { errorResponse } from "@/agent-server/errors";
import { collectInspiration, listInspiration } from "@/inspiration/server/service";
import { apiRoute, jsonRoute, requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/inspiration", noStore = { "cache-control": "no-store" };
export const GET = apiRoute(path, "GET", (req) => {
  try { return Response.json({ collections: listInspiration(requestStoreScope(req)) }, { headers: noStore }); }
  catch (e) { return errorResponse(e); }
});
export const POST = jsonRoute(path, "POST", CollectInspirationInputSchema, async ({ brief }, req) => {
  try { return Response.json(await collectInspiration(requestStoreScope(req), brief), { status: 201, headers: noStore }); }
  catch (e) { return errorResponse(e); }
}, 8 * 1024);
export const OPTIONS = scopedOptions(path);
