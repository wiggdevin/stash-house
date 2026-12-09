import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import type { StoreScope } from "@stash/schema";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/makes/:makeId, PATCH {title} and DELETE (drafts only; a saved make is a library item, delete that
 * instead: 409). DELETE also removes the make's export files. Owner: Maker-B.
 */
import { rmSync } from "node:fs";
import { z } from "zod";
import { MakeStore, getStore, latestRenderJob, hasActiveRenderForMake, makePath } from "@stash/data";
import { MakeIdSchema, MakeResponseSchema, isRenderActive } from "@stash/schema";
import { badInput, guarded, notFound, readJson, rejectForeignCaller, safeDecode } from "@/library/server/http";

type Ctx = { params: Promise<{ makeId: string }> };
const PatchSchema = z.strictObject({ title: z.string().trim().min(1).max(200) });

async function loadMake(storeScope: StoreScope, ctx: Ctx) {
  const id = safeDecode((await ctx.params).makeId);
  if (!MakeIdSchema.safeParse(id).success) return { id, make: null };
  return { id, make: new MakeStore(getStore(storeScope)).get(id) };
}

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const { make } = await loadMake(requestStoreScope(req), ctx);
  return make ? Response.json(MakeResponseSchema.parse({ make })) : notFound("unknown make");
}

async function handlePATCH(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const { make } = await loadMake(requestStoreScope(req), ctx);
  if (!make) return notFound("unknown make");
  const parsed = PatchSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const next = new MakeStore(getStore(requestStoreScope(req))).update(make.id, { title: parsed.data.title });
  return Response.json(MakeResponseSchema.parse({ make: next }));
}

async function handleDELETE(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const { make } = await loadMake(requestStoreScope(req), ctx);
  if (!make) return notFound("unknown make");
  const store = getStore(requestStoreScope(req));
  if (readAuthConfig().mode === "google") store.assertOwner();
  // A saved make is its library item; once that item is gone the record is only an orphan and may go (audit #167).
  if (make.status === "saved" && make.itemId && store.getItem(make.itemId)) {
    return Response.json({ error: "a saved make is a library item; delete the item instead" }, { status: 409 });
  }
  // A running render would write into a folder that is about to disappear (audit #88).
  if (readAuthConfig().mode === "google" ? hasActiveRenderForMake(store,make.id) : isRenderActive(latestRenderJob(store, make.id))) {
    return Response.json({ error: "a render is running for this make; cancel it first" }, { status: 409 });
  }
  const path=makePath(make.id,"",store.scope).abs;
  new MakeStore(store).delete(make.id);
  try {rmSync(path, { recursive: true, force: true });}
  catch {console.warn("make file cleanup failed");}
  return Response.json({ deleted: make.id });
}

const GET = guarded(handleGET);
const PATCH = guarded(handlePATCH);
const DELETE = guarded(handleDELETE);

const scopedGET = scopedRoute("/api/makes/[makeId]", "GET", GET);
export { scopedGET as GET };

const scopedPATCH = scopedRoute("/api/makes/[makeId]", "PATCH", PATCH);
export { scopedPATCH as PATCH };

const scopedDELETE = scopedRoute("/api/makes/[makeId]", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/makes/[makeId]");
