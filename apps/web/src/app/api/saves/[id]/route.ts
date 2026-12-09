import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/saves/:id -> { save }. PATCH /api/saves/:id: custom sort. `before` precedes the save, `after` follows it
 * (null = edge). One neighbour is enough; two must be adjacent. Both null is only valid when the save is alone on its board.
 */
import { MoveSaveInputSchema } from "@stash/schema";
import { MoveSaveError, getStore } from "@stash/data";
import { badInput, notFound, readJson, rejectForeignCaller, safeDecode, guarded } from "@/library/server/http";

type Ctx = { params: Promise<{ id: string }> };

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const save = getStore(requestStoreScope(req)).getSave(safeDecode((await ctx.params).id));
  return save ? Response.json({ save }) : notFound("unknown save");
}

async function handlePATCH(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  const parsed = MoveSaveInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const store = getStore(requestStoreScope(req));
  if (!store.getSave(id)) return notFound("unknown save");
  if (readAuthConfig().mode === "google" && [parsed.data.before,parsed.data.after].some(id=>id && !store.getSave(id))) return notFound();
  try {
    store.moveSave(id, parsed.data.before, parsed.data.after);
  } catch (e) {
    if (e instanceof MoveSaveError) return badInput(e.message);
    throw e;
  }
  return Response.json({ save: store.getSave(id) });
}

const GET = guarded(handleGET);
const PATCH = guarded(handlePATCH);

const scopedGET = scopedRoute("/api/saves/[id]", "GET", GET);
export { scopedGET as GET };

const scopedPATCH = scopedRoute("/api/saves/[id]", "PATCH", PATCH);
export { scopedPATCH as PATCH };

export const OPTIONS = scopedOptions("/api/saves/[id]");
