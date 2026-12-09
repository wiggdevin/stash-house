import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/** GET /api/ext/saves/recent?limit=12 (saves:read-own): items this token saved, newest first, with their rights. */
import { guarded } from "@/library/server/http";
import { authenticate } from "@/ext-server/guard";
import { recentSaves } from "@/ext-server/saves";

export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  const auth = authenticate(req, "saves:read-own");
  if ("response" in auth) return auth.response;
  const n = Number(new URL(req.url).searchParams.get("limit") ?? 12);
  const limit = Number.isInteger(n) && n >= 1 && n <= 50 ? n : 12;
  return Response.json({ items: recentSaves(requestStoreScope(req), auth.credential.id, limit) });
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/ext/saves/recent", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/ext/saves/recent");
