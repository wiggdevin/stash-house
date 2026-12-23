import { CreateRestyleInputSchema } from "@stash/schema";
import { errorResponse } from "@/agent-server/errors";
import { apiRoute, jsonRoute, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { refuseAgent } from "@/restyle/server/http";
import { createRestyle, listRestyles } from "@/restyle/server/service";

export const dynamic = "force-dynamic";
const path = "/api/restyle", noStore = { "cache-control": "no-store" };
export const GET = apiRoute(path, "GET", (req) => {
  try { return Response.json({ sets: listRestyles(requestStoreScope(req)) }, { headers: noStore }); }
  catch (e) { return errorResponse(e); }
});
/** Saves a set with its price. Nothing is made until the price is approved at /api/restyle/[id]/start. */
export const POST = jsonRoute(path, "POST", CreateRestyleInputSchema, async (input, req) => {
  try { refuseAgent(req); return Response.json({ set: await createRestyle(requestStoreScope(req), input) }, { status: 201, headers: noStore }); }
  catch (e) { return errorResponse(e); }
}, 32 * 1024);
export const OPTIONS = scopedOptions(path);
