import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/** GET /api/ext/tokens: extension tokens (never the token or its hash) and pending pair requests, for the page. */
import { guarded } from "@/library/server/http";
import { rejectNotOwnPage } from "@/ext-server/page-guard";
import { pendingPairs } from "@/ext-server/pairing";
import { listExtensionTokens } from "@/ext-server/tokens";

export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  const denied = rejectNotOwnPage(req);
  if (denied) return denied;
  const pending = pendingPairs().map((p) => ({ pairId: p.id, userCode: p.userCode, clientName: p.clientName, browser: p.browser, expiresAt: new Date(p.expiresAt).toISOString() }));
  return Response.json({ tokens: listExtensionTokens(requestStoreScope(req)), pending }, { headers: { "cache-control": "no-store" } });
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/ext/tokens", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/ext/tokens");
