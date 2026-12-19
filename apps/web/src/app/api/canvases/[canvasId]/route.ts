import { getIdentityStore, requireCanvasPhase } from "@stash/data";
import { CANVAS_ID_PATTERN } from "@stash/schema";
import { apiRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/canvases/[canvasId]";
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: { params: Promise<{ canvasId: string }> }) => {
  requireCanvasPhase(getIdentityStore());
  const id = safeDecode((await ctx.params).canvasId);
  return !CANVAS_ID_PATTERN.test(id) || !storeOf(req).deleteCanvas(id) ? notFound("unknown canvas") : Response.json({ deleted: id });
});
export const OPTIONS = scopedOptions(path);
