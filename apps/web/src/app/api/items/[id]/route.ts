import { UpdateItemInputSchema, type StashItem, type StoreAgentChange } from "@stash/schema";
import { PatchError, applyItemPatch, deleteItemWithChange, deleteUploads, getLibrary, updateItemWithChange, uploadExists, uploadPathsOf, type Store } from "@stash/data";
import { errorResponse } from "@/agent-server/errors";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { findItem } from "@/library/server/catalog";
import { requeueIfMediaChanged } from "@/insights-server/media";
import { itemInsight } from "@/library/server/insights";
import { checkSiteRunItems } from "@/maker/site/route-kit";
import { uploadKindProblem } from "@/library/server/upload-kinds";
import { readJson } from "@/library/server/http";
import { agentRunIdOf, agentWrite, changedRows, isAgentChangeRefused } from "../../_agent-receipt";

const path = "/api/items/[id]";
type Ctx = { params: Promise<{ id: string }> };
const missingOrRo = (id: string) => (getLibrary().summary(id) ? Response.json({ error: "library items are read-only" }, { status: 403 }) : notFound());
const cleanUploads = (store: Store, paths: string[]) => { try { deleteUploads(paths, store); } catch (e) { console.warn(`stash: could not remove uploads ${paths.join(", ")}:`, e); } };

/** The canonical item, untouched, and beside it (when anything is known) its `insight`: display values and status. */
export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  const store = storeOf(req), item = findItem(safeDecode((await ctx.params).id), store);
  if (!item) return notFound();
  if (new URL(req.url).searchParams.get("use") === "make") {
    try { await checkSiteRunItems(req, [item.id]); } catch (e) { return errorResponse(e); }
  }
  const insight = itemInsight(item, store);
  return Response.json(insight ? { item, insight } : { item });
});

/**
 * Whether a run's patch brings the item media that is another item's. No run tool uploads a file, so a stored path new
 * to this item is always another item's, even one that no item holds now: a run's own edits and deletes keep the old
 * upload for undo. A link can come from anywhere, so one is refused only while another item holds it.
 */
function takesMedia(store: Store, id: string, before: unknown, after: unknown): boolean {
  const refs = (v: unknown): { root: string; ref: string }[] => {
    if (!v || typeof v !== "object") return [];
    const { root, path, url } = v as Record<string, unknown>;
    const ref = root === "store" ? path : root === "remote" ? url : undefined;
    return typeof ref === "string" ? [{ root: String(root), ref }] : Object.values(v).flatMap(refs);
  };
  const had = new Set(refs(before).map((r) => r.ref)), added = refs(after).filter((r) => !had.has(r.ref));
  if (added.some((r) => r.root === "store")) return true;
  const holders = store.prepare("SELECT id, json FROM items WHERE workspace_id=:workspace AND instr(json, ?) > 0");
  return added.some(({ ref }) => holders.all(JSON.stringify(ref)).some((row) => row.id !== id && refs(JSON.parse(String(row.json))).some((r) => r.ref === ref)));
}
/**
 * Fields the owner decided in this patch: set to blank (never refill), or a title (an owner-typed title is never
 * replaced, even one equal to the page title) are marked; a field set to a value again is unmarked.
 */
function fieldMarks(patch: Record<string, unknown>): { cleared: string[]; set: string[] } {
  const cleared: string[] = [], set: string[] = [];
  const blank = (v: unknown) => v === null || v === "" || (Array.isArray(v) && v.length === 0);
  for (const f of ["tags", "colors", "summary"] as const) if (f in patch) (blank(patch[f]) ? cleared : set).push(f);
  if ("title" in patch) cleared.push("title");
  return { cleared, set };
}
export const PATCH = apiRoute(path, "PATCH", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), body = await readJson(req), store = storeOf(req), existing = store.getItem(id);
  if (!existing) return missingOrRo(id);
  const parsed = UpdateItemInputSchema.safeParse(body);
  if (!parsed.success) return badInput(parsed.error.issues);
  let next: StashItem;
  try { next = applyItemPatch(existing, parsed.data); }
  catch (e) { if (e instanceof PatchError) return badInput(e.detail ?? e.message); throw e; }
  if (parsed.data.payload !== undefined) { const p = uploadKindProblem(next.kind, next.payload); if (p) return badInput(p); }
  const before = new Set(uploadPathsOf(existing));
  const missing = uploadPathsOf(next).filter((p) => !before.has(p) && !uploadExists(p, store));
  if (missing.length) return readAuthConfig().mode === "google" ? notFound() : badInput(`unknown upload: ${missing.join(", ")}`);
  const agent = agentRunIdOf(req) !== null;
  // A run's right to use an item is by id, so it may not move another item's media behind that id.
  if (agent && takesMedia(store, id, existing.payload, next.payload))
    return Response.json({ error: "that media belongs to another item; a run may not move it to this one" }, { status: 403 });
  try {
    // An agent's edit commits only with its change, whose hold keeps the old uploads for undo.
    // A run's edit records the item row before and after it (a typed update_item), so its undo refuses when a person
    // edited the item since, instead of overwriting their edit with the pre-run version.
    // A person's edit and its field marks (their decisions: a cleared field is never refilled) commit together, so a
    // failed mark write cannot leave a cleared field that later refills. An agent run's edit can be undone, and marks
    // are not part of its change, so a run never sets them (its blank fields may refill after undo as before the run).
    agentWrite(req, store, (): StoreAgentChange | null => {
      if (agent) { const { item, change } = updateItemWithChange(store, next); next = item; return changedRows(change); }
      store.transaction(() => {
        next = store.putItem(next);
        store.markItemFields(id, fieldMarks(parsed.data as Record<string, unknown>));
      });
      return null;
    }, (change) => (change ? { change, label: `Updated item "${next.title}"` } : null));
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
  if (parsed.data.payload !== undefined) {
    try { requeueIfMediaChanged(store, next); } catch (e) { console.warn("stash: could not requeue insight:", e); }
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
