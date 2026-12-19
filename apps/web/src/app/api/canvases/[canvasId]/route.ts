/** DELETE /api/canvases/:canvasId (owner). Soft delete: the canvas leaves the list; its document and makes stay. */
import { getIdentityStore, getStore, requireCanvasPhase } from "@stash/data";
import { CANVAS_ID_PATTERN } from "@stash/schema";
import { requestStoreScope } from "@/lib/auth/context";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { guarded, notFound, rejectForeignCaller, safeDecode } from "@/library/server/http";

const path = "/api/canvases/[canvasId]";
type Ctx = { params: Promise<{ canvasId: string }> };

async function handleDELETE(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  requireCanvasPhase(getIdentityStore());
  const id = safeDecode((await ctx.params).canvasId);
  if (!CANVAS_ID_PATTERN.test(id)) return notFound("unknown canvas");
  if (!getStore(requestStoreScope(req)).deleteCanvas(id)) return notFound("unknown canvas");
  return Response.json({ deleted: id });
}

export const DELETE = scopedRoute(path, "DELETE", guarded(handleDELETE));
export const OPTIONS = scopedOptions(path);
