import { StartRestyleInputSchema } from "@stash/schema";
import { errorResponse } from "@/agent-server/errors";
import { jsonRoute, requestStoreScope, safeDecode, scopedOptions } from "@/lib/api-kit";
import { refuseAgent } from "@/restyle/server/http";
import { startRestyle } from "@/restyle/server/service";

export const dynamic = "force-dynamic";
const path = "/api/restyle/[id]/start";
/** The person's approval of one total. The work then runs on the server, whether or not the page stays open. */
export const POST = jsonRoute(path, "POST", StartRestyleInputSchema, async (input, req, ctx: { params: Promise<{ id: string }> }) => {
  try { refuseAgent(req); return Response.json({ set: startRestyle(requestStoreScope(req), safeDecode((await ctx.params).id), input) }, { status: 202, headers: { "cache-control": "no-store" } }); }
  catch (e) { return errorResponse(e); }
}, 4 * 1024);
export const OPTIONS = scopedOptions(path);
