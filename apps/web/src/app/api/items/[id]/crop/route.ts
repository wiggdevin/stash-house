import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/items/:id/crop (team request #5): save a box of a still as its own derived item. Body `CropInputSchema`
 * ({x, y, width, height, sourceWidth, sourceHeight, sourceUpdatedAt, boardId?}, integer natural pixels after EXIF
 * orientation). 201 {item}; refusals are {error} (400 bad box, 404 unknown item or board, 409 stale source or Made
 * board, 413 too large, 422 not a local png/jpeg/webp still, 429 busy, 503 no decoder). Logic: library/server/crop.ts.
 */
import { CropError, CropInputSchema, cropItem, magickDecoder, resolveMagick } from "@/library/server/crop";
import { badInput, readJson, rejectForeignCaller, safeDecode, guarded } from "@/library/server/http";

type Ctx = { params: Promise<{ id: string }> };

async function handlePOST(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  const parsed = CropInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  try {
    const { item } = await cropItem(getStore(requestStoreScope(req)), id, parsed.data, magickDecoder(resolveMagick()), req.signal);
    return Response.json({ item }, { status: 201 });
  } catch (e) {
    if (e instanceof CropError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/items/[id]/crop", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/items/[id]/crop");
