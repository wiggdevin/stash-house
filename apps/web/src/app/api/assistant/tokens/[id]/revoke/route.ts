import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/** POST /api/assistant/tokens/:id/revoke: revoke an assistant connection now. Only the app's own page on loopback. */
import { getStore, listCredentials, revokeCredential } from "@stash/data";
import { guarded, notFound, safeDecode } from "@/library/server/http";
import { rejectNotAssistantPage } from "@/assistant-server/page-guard";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

async function handlePOST(req: Request, ctx: Ctx) {
  const denied = rejectNotAssistantPage(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  const store = getStore(requestStoreScope(req));
  if (!listCredentials(store, "assistant").some((t) => t.id === id)) return notFound("unknown assistant connection");
  revokeCredential(store, id);
  return Response.json({ ok: true });
}

const POST = guarded(handlePOST);
const scopedPOST = scopedRoute("/api/assistant/tokens/[id]/revoke", "POST", POST);
export { scopedPOST as POST };
export const OPTIONS = scopedOptions("/api/assistant/tokens/[id]/revoke");
