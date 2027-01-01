import { RetryRestyleInputSchema } from "@stash/schema";
import { errorResponse } from "@/agent-server/errors";
import { jsonRoute, requestStoreScope, safeDecode, scopedOptions } from "@/lib/api-kit";
import { refuseAgent } from "@/restyle/server/http";
import { retryRestyle } from "@/restyle/server/service";

export const dynamic = "force-dynamic";
const path = "/api/restyle/[id]/retry";
/** A new price for the chosen rows. They run only when that price is approved at /api/restyle/[id]/start. */
export const POST = jsonRoute(path, "POST", RetryRestyleInputSchema, async (input, req, ctx: { params: Promise<{ id: string }> }) => {
  try { refuseAgent(req); return Response.json({ set: await retryRestyle(requestStoreScope(req), safeDecode((await ctx.params).id), input) }, { headers: { "cache-control": "no-store" } }); }
  catch (e) { return errorResponse(e); }
}, 8 * 1024);
export const OPTIONS = scopedOptions(path);
