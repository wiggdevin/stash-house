import { jsonRoute, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { CropError, CropInputSchema, cropItem, magickDecoder, resolveMagick } from "@/library/server/crop";

const path = "/api/items/[id]/crop";
export const POST = jsonRoute(path, "POST", CropInputSchema, async (data, req, ctx: { params: Promise<{ id: string }> }) => {
  try {
    const { item } = await cropItem(storeOf(req), safeDecode((await ctx.params).id), data, magickDecoder(resolveMagick()), req.signal);
    return Response.json({ item }, { status: 201 });
  } catch (e) { if (e instanceof CropError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
});
export const OPTIONS = scopedOptions(path);
