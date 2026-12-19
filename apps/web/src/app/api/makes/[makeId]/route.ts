import { rmSync } from "node:fs";
import { z } from "zod";
import { MakeStore, hasActiveRenderForMake, latestRenderJob, makePath } from "@stash/data";
import { MakeResponseSchema, isRenderActive } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, loadMake, parseJson, scopedOptions } from "@/lib/api-kit";

const path = "/api/makes/[makeId]";
type Ctx = { params: Promise<{ makeId: string }> };
const PatchSchema = z.strictObject({ title: z.string().trim().min(1).max(200) });

export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  const loaded = await loadMake(req, ctx);
  return loaded instanceof Response ? loaded : Response.json(MakeResponseSchema.parse({ make: loaded.make }));
});
export const PATCH = apiRoute(path, "PATCH", async (req, ctx: Ctx) => {
  const loaded = await loadMake(req, ctx);
  if (loaded instanceof Response) return loaded;
  const body = await parseJson(req, PatchSchema);
  return body.ok ? Response.json(MakeResponseSchema.parse({ make: new MakeStore(loaded.store).update(loaded.make.id, { title: body.data.title }) })) : body.res;
});
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  const loaded = await loadMake(req, ctx);
  if (loaded instanceof Response) return loaded;
  const { make, store } = loaded, isGoogle = readAuthConfig().mode === "google";
  if (isGoogle) store.assertOwner();
  if (make.status === "saved" && make.itemId && store.getItem(make.itemId)) return Response.json({ error: "a saved make is a library item; delete the item instead" }, { status: 409 });
  if (isGoogle ? hasActiveRenderForMake(store, make.id) : isRenderActive(latestRenderJob(store, make.id))) return Response.json({ error: "a render is running for this make; cancel it first" }, { status: 409 });
  const dir = makePath(make.id, "", store.scope).abs;
  new MakeStore(store).delete(make.id);
  try { rmSync(dir, { recursive: true, force: true }); } catch { console.warn("make file cleanup failed"); }
  return Response.json({ deleted: make.id });
});
export const OPTIONS = scopedOptions(path);
