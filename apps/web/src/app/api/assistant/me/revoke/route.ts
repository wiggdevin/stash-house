import { revokeCredential } from "@stash/data";
import { scopedOptions } from "@/lib/api-kit";
import { assistantRoute } from "@/assistant-server/guard";

export const dynamic = "force-dynamic";
const path = "/api/assistant/me/revoke";
export const POST = assistantRoute(path, "POST", null, "revoke", ({ credential, store }) => {
  revokeCredential(store, credential.id);
  return Response.json({ ok: true });
});
export const OPTIONS = scopedOptions(path);
