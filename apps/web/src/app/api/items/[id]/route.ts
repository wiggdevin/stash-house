import { UpdateItemInputSchema, type StoreAgentChange } from "@stash/schema";
import { PatchError, applyItemPatch, deleteItemWithChange, deleteUploads, getLibrary, uploadExists, uploadPathsOf, type Store } from "@stash/data";
import { errorResponse } from "@/agent-server/errors";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { findItem } from "@/library/server/catalog";
import { checkSiteRunItems } from "@/maker/site/route-kit";
import { uploadKindProblem } from "@/library/server/upload-kinds";
import { readJson } from "@/library/server/http";
import { agentRunIdOf, agentWrite, isAgentChangeRefused } from "../../_agent-receipt";
import { updateItemWithChange } from "../../_item-change-shim";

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
    // A run's edit records the item row before and after it (a typed update_item), so its undo refuses when a person
    // edited the item since, instead of overwriting their edit with the pre-run version.
    agentWrite(req, store, (): StoreAgentChange | null => {
      if (agent) return updateItemWithChange(store, next).change;
      store.putItem(next);
      return null;
    }, (change) => (change ? { change, label: `Updated item "${next.title}"` } : null));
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
  // With a run header the delete records every row it removes (the item, each save under its own id, memberships,
  // picks and covers) as one typed change, so its undo brings the same saves back; without one it is the plain delete.
  const remove = (): { res: { removedSaves: number } | null; change: StoreAgentChange | null } => {
    if (!runId) return { res: store.deleteItem(id), change: null };
    const typed = deleteItemWithChange(store, id);
    return typed ? { res: { removedSaves: typed.removedSaves }, change: typed.change } : { res: null, change: null };
  };
  let out: ReturnType<typeof remove>;
  try {
    out = agentWrite(req, store, remove, ({ change }) => (change ? { change, label: `Deleted item "${existing.title}"` } : null));
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
  if (!out.res) return notFound();
  if (!runId) cleanUploads(store, uploadPathsOf(existing));
  return Response.json({ deleted: id, removedSaves: out.res.removedSaves });
});
export const OPTIONS = scopedOptions(path);
