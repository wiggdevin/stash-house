import { revokeCredential } from "@stash/data";
import { scopedOptions, storeOf } from "@/lib/api-kit";
import { extRoute } from "@/ext-server/guard";

export const dynamic = "force-dynamic";
const path = "/api/ext/me/revoke";
export const POST = extRoute(path, "POST", null, (req, c) => {
  revokeCredential(storeOf(req), c.id);
  return Response.json({ revoked: true, tokenId: c.id });
});
export const OPTIONS = scopedOptions(path);
