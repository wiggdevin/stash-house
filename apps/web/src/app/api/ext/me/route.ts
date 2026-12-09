import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** GET /api/ext/me: who this token is (name, scopes, expiry). Any live extension token. */
import { guarded } from "@/library/server/http";
import { authenticate } from "@/ext-server/guard";

export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  const auth = authenticate(req, null);
  if ("response" in auth) return auth.response;
  const c = auth.credential;
  return Response.json({ tokenId: c.id, name: c.name, browser: c.browser, scopes: c.scopes, expiresAt: c.expiresAt, server: "stash-house", apiVersion: 1, capabilities: { referenceType: true } });
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/ext/me", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/ext/me");
