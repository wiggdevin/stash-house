import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/ext/me/revoke: the extension revokes its own token on Unpair (review 1z W7). Same guard as every
 * /api/ext/* route; any live extension token may revoke itself and only itself.
 */
import { getStore, revokeCredential } from "@stash/data";
import { guarded } from "@/library/server/http";
import { authenticate } from "@/ext-server/guard";

export const dynamic = "force-dynamic";

async function handlePOST(req: Request) {
  const auth = authenticate(req, null);
  if ("response" in auth) return auth.response;
  revokeCredential(getStore(requestStoreScope(req)), auth.credential.id);
  return Response.json({ revoked: true, tokenId: auth.credential.id });
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/ext/me/revoke", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/ext/me/revoke");
