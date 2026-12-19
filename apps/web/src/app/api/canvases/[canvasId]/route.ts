import { getIdentityStore, requireCanvasPhase } from "@stash/data";
import { CANVAS_ID_PATTERN, RenameCanvasInputSchema } from "@stash/schema";
import { apiRoute, badInput, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/canvases/[canvasId]";
type Ctx = { params: Promise<{ canvasId: string }> };

export const PATCH = jsonRoute(path, "PATCH", RenameCanvasInputSchema, async (data, req, ctx: Ctx) => {
  requireCanvasPhase(getIdentityStore());
  const id = safeDecode((await ctx.params).canvasId);
  if (!CANVAS_ID_PATTERN.test(id)) return notFound("unknown canvas");
  const store = storeOf(req);
  try {
    if (!store.renameCanvas(id, data.title)) return notFound("unknown canvas");
  } catch (e) {
    if (e instanceof Error) return badInput(e.message);
    throw e;
  }
  const canvas = store.listCanvasSummaries().find((c) => c.id === id) ?? { id, title: data.title };
  return Response.json({ canvas });
});
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  requireCanvasPhase(getIdentityStore());
  const id = safeDecode((await ctx.params).canvasId);
  return !CANVAS_ID_PATTERN.test(id) || !storeOf(req).deleteCanvas(id) ? notFound("unknown canvas") : Response.json({ deleted: id });
});
export const OPTIONS = scopedOptions(path);
