import { apiRoute, canvasScopeOrNotFound, notFound, scopedOptions } from "@/lib/api-kit";
import { smartRunRefusal } from "@/library/server/smart-routes";

const path = "/api/canvases/[canvasId]/restore";
type Ctx = { params: Promise<{ canvasId: string }> };
/**
 * Brings a deleted canvas back with its id, title and content, for whoever may delete it. A canvas that is live already
 * gets the same answer, so a repeated request is safe. Agent runs are refused: a restore has no undo on their receipt.
 */
export const POST = apiRoute(path, "POST", async (req, ctx: Ctx) => {
  const refused = smartRunRefusal(req);
  if (refused) return refused;
  const scope = await canvasScopeOrNotFound(req, ctx);
  if (scope instanceof Response) return scope;
  const { id, store } = scope;
  store.restoreCanvasByPerson(id);
  const canvas = store.listCanvasSummaries().find((c) => c.id === id);
  return canvas ? Response.json({ canvas }) : notFound("unknown canvas");
});
export const OPTIONS = scopedOptions(path);
