import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** GET /api/assistant/items/:id: one item, the list allowlist plus summary, note, prompt and palette. Never media. */
import { findItem } from "@/library/server/catalog";
import { guarded, notFound, safeDecode } from "@/library/server/http";
import { withAssistant } from "@/assistant-server/guard";
import { assistantDetail } from "@/assistant-server/view";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

async function handleGET(req: Request, ctx: Ctx) {
  return withAssistant(req, "library:read", "get_item", async ({ store }) => {
    const id = safeDecode((await ctx.params).id);
    const item = id && id.length <= 200 ? findItem(id, store) : null;
    if (!item) return notFound("unknown item");
    return Response.json(assistantDetail(item, store));
  });
}

const GET = guarded(handleGET);
const scopedGET = scopedRoute("/api/assistant/items/[id]", "GET", GET);
export { scopedGET as GET };
export const OPTIONS = scopedOptions("/api/assistant/items/[id]");
