import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** POST /api/assistant/me/revoke: revoke the calling connection now (idempotent; a revoked token gets 401 after). */
import { revokeCredential } from "@stash/data";
import { guarded } from "@/library/server/http";
import { withAssistant } from "@/assistant-server/guard";

export const dynamic = "force-dynamic";

async function handlePOST(req: Request) {
  return withAssistant(req, null, "revoke", ({ credential, store }) => {
    revokeCredential(store, credential.id);
    return Response.json({ ok: true });
  });
}

const POST = guarded(handlePOST);
const scopedPOST = scopedRoute("/api/assistant/me/revoke", "POST", POST);
export { scopedPOST as POST };
export const OPTIONS = scopedOptions("/api/assistant/me/revoke");
