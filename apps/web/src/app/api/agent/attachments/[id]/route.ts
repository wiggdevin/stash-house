import { apiRoute, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { refuseBody } from "@/library/server/http";
import { removeEphemeral } from "@/ephemeral/media";

export const dynamic = "force-dynamic";
const path = "/api/agent/attachments/[id]";

/** The composer dropped an attachment before sending: it goes now. Always 204, so a handle's existence never leaks. */
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: { params: Promise<{ id: string }> }) => {
  const refused = await refuseBody(req);
  if (refused) return refused;
  removeEphemeral(requestStoreScope(req), (await ctx.params).id, "attachment");
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
});
export const OPTIONS = scopedOptions(path);
