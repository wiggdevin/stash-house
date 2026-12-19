import { UpdateItemInputSchema } from "@stash/schema";
import { PatchError, ReceiptStore, applyItemPatch, deleteUploads, getLibrary, uploadExists, uploadPathsOf, type Store } from "@stash/data";
import { errorResponse } from "@/agent-server/errors";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { findItem } from "@/library/server/catalog";
import { checkSiteRunItems } from "@/maker/site/route-kit";
import { uploadKindProblem } from "@/library/server/upload-kinds";
import { readJson } from "@/library/server/http";
import { agentRunIdOf, agentWrite, isAgentChangeRefused } from "../../_agent-receipt";

const path = "/api/items/[id]";
type Ctx = { params: Promise<{ id: string }> };
const missingOrRo = (id: string) => (getLibrary().summary(id) ? Response.json({ error: "library items are read-only" }, { status: 403 }) : notFound());
const cleanUploads = (store: Store, paths: string[]) => { try { deleteUploads(paths, store); } catch (e) { console.warn(`stash: could not remove uploads ${paths.join(", ")}:`, e); } };

export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  const item = findItem(safeDecode((await ctx.params).id), storeOf(req));
  if (!item) return notFound();
  if (new URL(req.url).searchParams.get("use") === "make") {
    try { await checkSiteRunItems(req, [item.id]); } catch (e) { return errorResponse(e); }
  }
  return Response.json({ item });
});
export const PATCH = apiRoute(path, "PATCH", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), body = await readJson(req), store = storeOf(req), existing = store.getItem(id);
  if (!existing) return missingOrRo(id);
  const parsed = UpdateItemInputSchema.safeParse(body);
  if (!parsed.success) return badInput(parsed.error.issues);
  let next;
  try { next = applyItemPatch(existing, parsed.data); }
  catch (e) { if (e instanceof PatchError) return badInput(e.detail ?? e.message); throw e; }
  if (parsed.data.payload !== undefined) { const p = uploadKindProblem(next.kind, next.payload); if (p) return badInput(p); }
  const before = new Set(uploadPathsOf(existing));
  const missing = uploadPathsOf(next).filter((p) => !before.has(p) && !uploadExists(p, store));
  if (missing.length) return readAuthConfig().mode === "google" ? notFound() : badInput(`unknown upload: ${missing.join(", ")}`);
  const agent = agentRunIdOf(req) !== null;
  try {
    // An agent's edit commits only with its change, whose hold keeps the old uploads for undo.
    agentWrite(req, store, () => store.putItem(next), () => ({ change: { action: "update_item", itemId: id, before: existing }, label: `Updated item "${next.title}"` }));
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
  if (!agent) {
    const kept = new Set(uploadPathsOf(next));
    cleanUploads(store, [...before].filter((p) => !kept.has(p)));
  }
  return Response.json({ item: next });
});
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), store = storeOf(req), existing = store.getItem(id);
  if (!existing) return missingOrRo(id);
  const runId = agentRunIdOf(req);
  const remove = () => store.transaction(() => {
    const itemSaves = runId
      ? store.boardsOfItem(id).flatMap((boardId) =>
          store.listSaves(boardId).filter((s) => s.itemId === id).map((s) => ({ boardId: s.boardId, part: s.part })),
        )
      : [];
    const memberships = runId ? store.listMembershipsOfItem(id) : [];
    const deleted = store.deleteItem(id);
    if (!deleted) return { res: null, trash: null };
    const trashEntry = runId
      ? new ReceiptStore(store).trashEntity("item", id, { item: existing, saves: itemSaves, memberships })
      : null;
    return { res: deleted, trash: trashEntry };
  });
  let out: ReturnType<typeof remove>;
  try {
    out = agentWrite(req, store, remove, ({ trash }) =>
      (trash ? { change: { action: "delete_item", trashId: trash.id, itemId: id }, label: `Deleted item "${existing.title}"` } : null));
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
  if (!out.res) return notFound();
  if (!runId) cleanUploads(store, uploadPathsOf(existing));
  return Response.json({ deleted: id, removedSaves: out.res.removedSaves });
});
export const OPTIONS = scopedOptions(path);
