import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/** POST /api/ext/tokens/:id/revoke: revoke an extension token now. Only the app's own page. */
import { getStore, revokeCredential } from "@stash/data";
import { guarded, notFound, safeDecode } from "@/library/server/http";
import { rejectNotOwnPage } from "@/ext-server/page-guard";
import { listExtensionTokens } from "@/ext-server/tokens";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

async function handlePOST(req: Request, ctx: Ctx) {
  const denied = rejectNotOwnPage(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  if (!listExtensionTokens(requestStoreScope(req)).some((t) => t.id === id)) return notFound("unknown extension token");
  revokeCredential(getStore(requestStoreScope(req)), id);
  return Response.json({ ok: true });
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/ext/tokens/[id]/revoke", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/ext/tokens/[id]/revoke");
