import { requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { extRoute } from "@/ext-server/guard";
import { recentSaves } from "@/ext-server/saves";

export const dynamic = "force-dynamic";
const path = "/api/ext/saves/recent";
export const GET = extRoute(path, "GET", "saves:read-own", (req, credential) => {
  const n = Number(new URL(req.url).searchParams.get("limit") ?? 12);
  return Response.json({ items: recentSaves(requestStoreScope(req), credential.id, Number.isInteger(n) && n >= 1 && n <= 50 ? n : 12) });
});
export const OPTIONS = scopedOptions(path);
