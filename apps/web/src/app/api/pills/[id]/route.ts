import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/** PATCH /api/pills/:id (rename, hide, move) and DELETE /api/pills/:id (saved pills only). Owner: Maker-B. */
import { UpdatePillInputSchema } from "@stash/schema";
import { PillError, deletePill, getStore, updatePill } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { listPills } from "@stash/data";
import { badInput, guarded, notFound, readJson, rejectForeignCaller, safeDecode } from "@/library/server/http";

type Ctx = { params: Promise<{ id: string }> };

const pillError = (e: unknown) => (e instanceof PillError ? Response.json({ error: e.message }, { status: e.status }) : null);

async function handlePATCH(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  const parsed = UpdatePillInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const store=getStore(requestStoreScope(req));
  if (readAuthConfig().mode === "google" && [parsed.data.before,parsed.data.after].some(id=>id && !listPills(store).some(p=>p.id===id))) return notFound();
  try {
    const pill = updatePill(store, id, parsed.data);
    return pill ? Response.json({ pill }) : notFound("unknown pill");
  } catch (e) {
    const res = pillError(e);
    if (res) return res;
    throw e;
  }
}

async function handleDELETE(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  try {
    return deletePill(getStore(requestStoreScope(req)), id) ? Response.json({ deleted: id }) : notFound("unknown pill");
  } catch (e) {
    const res = pillError(e);
    if (res) return res;
    throw e;
  }
}

const PATCH = guarded(handlePATCH);
const DELETE = guarded(handleDELETE);

const scopedPATCH = scopedRoute("/api/pills/[id]", "PATCH", PATCH);
export { scopedPATCH as PATCH };

const scopedDELETE = scopedRoute("/api/pills/[id]", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/pills/[id]");
