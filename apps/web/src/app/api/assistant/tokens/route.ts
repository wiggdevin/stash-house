import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/** GET /api/assistant/tokens: assistant connections (never the token or its hash) and pending assistant pairings,
 * for /connect-assistant. Only the app's own page on loopback. */
import { getStore, listCredentials } from "@stash/data";
import { guarded } from "@/library/server/http";
import { rejectNotAssistantPage } from "@/assistant-server/page-guard";
import { pendingPairs } from "@/ext-server/pairing";

export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  const denied = rejectNotAssistantPage(req);
  if (denied) return denied;
  const tokens = listCredentials(getStore(requestStoreScope(req)), "assistant").map(({ id, name, scopes, createdAt, lastUsedAt, expiresAt, revokedAt }) => ({ id, name, scopes, createdAt, lastUsedAt, expiresAt, revokedAt }));
  const pending = pendingPairs(Date.now(), "assistant").map((p) => ({ pairId: p.id, userCode: p.userCode, clientName: p.clientName, expiresAt: new Date(p.expiresAt).toISOString() }));
  return Response.json({ tokens, pending }, { headers: { "cache-control": "no-store" } });
}

const GET = guarded(handleGET);
const scopedGET = scopedRoute("/api/assistant/tokens", "GET", GET);
export { scopedGET as GET };
export const OPTIONS = scopedOptions("/api/assistant/tokens");
