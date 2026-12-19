import { UpdatePillInputSchema } from "@stash/schema";
import { PillError, deletePill, listPills, updatePill } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/pills/[id]";
type Ctx = { params: Promise<{ id: string }> };
const pillErr = (e: unknown) => { if (e instanceof PillError) return Response.json({ error: e.message }, { status: e.status }); throw e; };

export const PATCH = jsonRoute(path, "PATCH", UpdatePillInputSchema, async (data, req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), store = storeOf(req);
  if (readAuthConfig().mode === "google" && [data.before, data.after].some((x) => x && !listPills(store).some((p) => p.id === x))) return notFound();
  try { const pill = updatePill(store, id, data); return pill ? Response.json({ pill }) : notFound("unknown pill"); }
  catch (e) { return pillErr(e); }
});
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id);
  try { return deletePill(storeOf(req), id) ? Response.json({ deleted: id }) : notFound("unknown pill"); }
  catch (e) { return pillErr(e); }
});
export const OPTIONS = scopedOptions(path);
