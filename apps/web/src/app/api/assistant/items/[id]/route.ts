import { notFound, safeDecode, scopedOptions } from "@/lib/api-kit";
import { findItem } from "@/library/server/catalog";
import { assistantRoute } from "@/assistant-server/guard";
import { assistantDetail } from "@/assistant-server/view";

export const dynamic = "force-dynamic";
const path = "/api/assistant/items/[id]";
export const GET = assistantRoute(path, "GET", "library:read", "get_item", async ({ store }, _req, ctx: { params: Promise<{ id: string }> }) => {
  const id = safeDecode((await ctx.params).id), item = id && id.length <= 200 ? findItem(id, store) : null;
  return item ? Response.json(assistantDetail(item, store)) : notFound("unknown item");
});
export const OPTIONS = scopedOptions(path);
