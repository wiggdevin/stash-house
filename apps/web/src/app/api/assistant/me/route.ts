import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** GET /api/assistant/me: what this connection may do, what is left today and when it expires. No scope needed. */
import { guarded } from "@/library/server/http";
import { assistantAllowance, assistantSaveSwitchedOn, withAssistant } from "@/assistant-server/guard";
import { ASSISTANT_API_VERSION } from "@/assistant-server/view";

export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  return withAssistant(req, null, "get_library_access", ({ credential, store }) =>
    Response.json({
      scopes: credential.scopes,
      ...assistantAllowance(store, credential.id),
      expiresAt: credential.expiresAt,
      savingOn: assistantSaveSwitchedOn(),
      version: ASSISTANT_API_VERSION,
    }),
  );
}

const GET = guarded(handleGET);
const scopedGET = scopedRoute("/api/assistant/me", "GET", GET);
export { scopedGET as GET };
export const OPTIONS = scopedOptions("/api/assistant/me");
