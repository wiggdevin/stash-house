import { getIdentityStore, ReceiptStore, requireCanvasPhase } from "@stash/data";
import { CANVAS_ID_PATTERN, RenameCanvasInputSchema } from "@stash/schema";
import { apiRoute, badInput, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, agentWrite, isAgentChangeRefused } from "../../_agent-receipt";

const path = "/api/canvases/[canvasId]";
type Ctx = { params: Promise<{ canvasId: string }> };

export const PATCH = jsonRoute(path, "PATCH", RenameCanvasInputSchema, async (data, req, ctx: Ctx) => {
  requireCanvasPhase(getIdentityStore());
  const id = safeDecode((await ctx.params).canvasId);
  if (!CANVAS_ID_PATTERN.test(id)) return notFound("unknown canvas");
  const store = storeOf(req);
  const agent = agentRunIdOf(req) !== null;
  try {
    const renamed = agentWrite(req, store, () => {
      const before = agent ? store.listCanvasSummaries().find((c) => c.id === id) ?? null : null;
      return { before, ok: store.renameCanvas(id, data.title) };
    }, ({ before, ok }) => (ok && before
      ? { change: { action: "rename_canvas", canvasId: id, previousTitle: before.title }, label: `Renamed canvas to "${data.title}"` }
      : null));
    if (!renamed.ok) return notFound("unknown canvas");
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    if (e instanceof Error) return badInput(e.message);
    throw e;
  }
  const canvas = store.listCanvasSummaries().find((c) => c.id === id) ?? { id, title: data.title };
  return Response.json({ canvas });
});
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  requireCanvasPhase(getIdentityStore());
  const id = safeDecode((await ctx.params).canvasId);
  if (!CANVAS_ID_PATTERN.test(id)) return notFound("unknown canvas");
  const store = storeOf(req);
  const agent = agentRunIdOf(req) !== null;
  try {
    // The soft delete and its trash entry are one transaction; an agent's also commits only with its change.
    const out = agentWrite(req, store, () => store.transaction(() => {
      const before = agent ? store.listCanvasSummaries().find((c) => c.id === id) ?? null : null;
      if (!store.deleteCanvas(id)) return null;
      const trash = before ? new ReceiptStore(store).trashEntity("canvas", id, { id: before.id, title: before.title, createdAt: before.createdAt }) : null;
      return { before, trash };
    }), (o) => (o?.before && o.trash
      ? { change: { action: "delete_canvas", trashId: o.trash.id, canvasId: id, title: o.before.title }, label: `Deleted canvas "${o.before.title}"` }
      : null));
    if (!out) return notFound("unknown canvas");
    return Response.json({ deleted: id });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
