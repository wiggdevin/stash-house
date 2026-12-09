import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import type { StoreScope } from "@stash/schema";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/items/:id (library or user item). PATCH and DELETE change user items only: library items are
 * read-only (403), unknown ids are 404.
 */
import { UpdateItemInputSchema } from "@stash/schema";
import { PatchError, applyItemPatch, deleteUploads, getLibrary, getStore, uploadExists, uploadPathsOf } from "@stash/data";
import { errorResponse } from "@/agent-server/errors";
import { findItem } from "@/library/server/catalog";
import { checkSiteRunItems } from "@/maker/site/route-kit";
import { uploadKindProblem } from "@/library/server/upload-kinds";
import { containsStoreMedia, badInput, notFound, readJson, safeDecode, rejectForeignCaller, guarded } from "@/library/server/http";

type Ctx = { params: Promise<{ id: string }> };

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const { id } = await ctx.params;
  const item = findItem(safeDecode(id), scopedStore(requestStoreScope(req)));
  if (!item) return notFound();
  // ?use=make is a maker layer read (add_layer, a font, a palette): an agent run may use only its allowed set.
  if (new URL(req.url).searchParams.get("use") === "make") {
    try {
      await checkSiteRunItems(req, [item.id]);
    } catch (e) {
      return errorResponse(e);
    }
  }
  return Response.json({ item });
}

const readOnly = () => Response.json({ error: "library items are read-only" }, { status: 403 });

async function handlePATCH(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  // Every await comes first. From the read of the item to the write there is no await, so a DELETE or another
  // PATCH cannot run in between (no stale upsert that brings a deleted item back, no lost update).
  const body = await readJson(req);
  const store = getStore(requestStoreScope(req));
  const existing = store.getItem(id);
  if (!existing) return getLibrary().summary(id) ? readOnly() : notFound();
  const parsed = UpdateItemInputSchema.safeParse(body);
  if (!parsed.success) return badInput(parsed.error.issues);
  let next;
  try {
    next = applyItemPatch(existing, parsed.data);
  } catch (e) {
    if (e instanceof PatchError) return badInput(e.detail ?? e.message);
    throw e;
  }
  if (parsed.data.payload !== undefined) {
    const kindProblem = uploadKindProblem(next.kind, next.payload);
    if (kindProblem) return badInput(kindProblem);
  }
  if (readAuthConfig().mode === "google" && containsStoreMedia(next)) return Response.json({error:"forbidden"},{status:403});
  const before = new Set(uploadPathsOf(existing));
  const missing = uploadPathsOf(next).filter((p) => !before.has(p) && !uploadExists(p));
  if (missing.length) return badInput(`unknown upload: ${missing.join(", ")}`);
  store.putItem(next);
  // Files the item no longer points at are removed, unless another user item still uses them.
  const kept = new Set(uploadPathsOf(next));
  if (readAuthConfig().mode === "open") cleanUploads(unshared(requestStoreScope(req), [...before].filter((p) => !kept.has(p)), id));
  return Response.json({ item: next });
}

async function handleDELETE(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  const store = getStore(requestStoreScope(req));
  const existing = store.getItem(id);
  if (!existing) return getLibrary().summary(id) ? readOnly() : notFound();
  const res = store.deleteItem(id);
  if (!res) return notFound();
  if (readAuthConfig().mode === "open") cleanUploads(unshared(requestStoreScope(req), uploadPathsOf(existing), id));
  return Response.json({ deleted: id, removedSaves: res.removedSaves });
}

/** File cleanup runs after the DB commit, so a failure here must not turn a done change into a 500. */
function cleanUploads(paths: string[]): void {
  try {
    deleteUploads(paths);
  } catch (e) {
    console.warn(`stash: could not remove uploads ${paths.join(", ")}:`, e);
  }
}

/** Upload paths not used by any other user item. */
function unshared(storeScope: StoreScope, paths: string[], selfId: string): string[] {
  if (paths.length === 0) return [];
  const used = new Set(getStore(storeScope).listItems().filter((i) => i.id !== selfId).flatMap(uploadPathsOf));
  return paths.filter((p) => !used.has(p));
}

const GET = guarded(handleGET);
const PATCH = guarded(handlePATCH);
const DELETE = guarded(handleDELETE);

const scopedGET = scopedRoute("/api/items/[id]", "GET", GET);
export { scopedGET as GET };

const scopedPATCH = scopedRoute("/api/items/[id]", "PATCH", PATCH);
export { scopedPATCH as PATCH };

const scopedDELETE = scopedRoute("/api/items/[id]", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/items/[id]");
