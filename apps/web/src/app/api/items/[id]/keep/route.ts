import { keepItem } from "@stash/data";
import { apiRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/items/[id]/keep";
/** Saves a draft generation to the library; an item already there stays as it is. */
export const POST = apiRoute(path, "POST", async (req, ctx: { params: Promise<{ id: string }> }) => {
  const item = keepItem(storeOf(req), safeDecode((await ctx.params).id));
  return item ? Response.json({ item }) : notFound();
});
export const OPTIONS = scopedOptions(path);
