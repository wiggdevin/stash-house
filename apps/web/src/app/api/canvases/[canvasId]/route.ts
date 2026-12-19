import { getIdentityStore, ReceiptStore, requireCanvasPhase } from "@stash/data";
import { CANVAS_ID_PATTERN, RenameCanvasInputSchema } from "@stash/schema";
import { apiRoute, badInput, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, recordAgentChange } from "../../_agent-receipt";

const path = "/api/canvases/[canvasId]";
type Ctx = { params: Promise<{ canvasId: string }> };

export const PATCH = jsonRoute(path, "PATCH", RenameCanvasInputSchema, async (data, req, ctx: Ctx) => {
  requireCanvasPhase(getIdentityStore());
  const id = safeDecode((await ctx.params).canvasId);
  if (!CANVAS_ID_PATTERN.test(id)) return notFound("unknown canvas");
  const store = storeOf(req);
  const runId = agentRunIdOf(req);
  const before = runId ? store.listCanvasSummaries().find((c) => c.id === id) ?? null : null;
  try {
    if (!store.renameCanvas(id, data.title)) return notFound("unknown canvas");
  } catch (e) {
    if (e instanceof Error) return badInput(e.message);
    throw e;
  }
  if (runId && before) {
    recordAgentChange(req, { action: "rename_canvas", canvasId: id, previousTitle: before.title }, `Renamed canvas to "${data.title}"`);
  }
  const canvas = store.listCanvasSummaries().find((c) => c.id === id) ?? { id, title: data.title };
  return Response.json({ canvas });
});
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  requireCanvasPhase(getIdentityStore());
  const id = safeDecode((await ctx.params).canvasId);
  if (!CANVAS_ID_PATTERN.test(id)) return notFound("unknown canvas");
  const store = storeOf(req);
  const runId = agentRunIdOf(req);
  const before = runId ? store.listCanvasSummaries().find((c) => c.id === id) ?? null : null;
  if (!store.deleteCanvas(id)) return notFound("unknown canvas");
  if (runId && before) {
    const trash = new ReceiptStore(store).trashEntity("canvas", id, { id: before.id, title: before.title, createdAt: before.createdAt });
    recordAgentChange(
      req,
      { action: "delete_canvas", trashId: trash.id, canvasId: id, title: before.title },
      `Deleted canvas "${before.title}"`,
    );
  }
  return Response.json({ deleted: id });
});
export const OPTIONS = scopedOptions(path);
