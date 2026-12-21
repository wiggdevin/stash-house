import { rmSync } from "node:fs";
import { z } from "zod";
import { MakeStore, hasActiveRenderForMake, latestRenderJob, makePath, type Store } from "@stash/data";
import { MakeResponseSchema, isRenderActive, type Make } from "@stash/schema";
import { agentRunOf, AgentHttpError } from "@/agent-server/errors";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, loadMake, parseJson, scopedOptions } from "@/lib/api-kit";

const path = "/api/makes/[makeId]";
type Ctx = { params: Promise<{ makeId: string }> };
const PatchSchema = z.strictObject({ title: z.string().trim().min(1).max(200) });

/** What an agent run's DELETE of a make is answered with (403). */
const AGENT_MAKE_DELETE_REFUSED = "an agent run does not delete makes: a make a run left stays until a person deletes it";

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
/**
 * Why `make` may not be deleted now, read from the store: a saved make is a library item, and a running or queued render
 * works on the make's folder. Null when it may go.
 */
function deleteRefusal(store: Store, make: Make, isGoogle: boolean): string | null {
  if (make.status === "saved" && make.itemId && store.getItem(make.itemId)) return "a saved make is a library item; delete the item instead";
  return (isGoogle ? hasActiveRenderForMake(store, make.id) : isRenderActive(latestRenderJob(store, make.id))) ? "a render is running for this make; cancel it first" : null;
}
/**
 * Deleting a make is a person's step. An agent run's request (the agent run header) is refused before anything is read:
 * a run's cleanup never deletes a make, since a person can link a frame to it or start a render of it right after any
 * check the run or this route makes, and no tool deletes one. A make a run left stays, named in the run's answer.
 */
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  try { if (agentRunOf(req)) return Response.json({ error: AGENT_MAKE_DELETE_REFUSED }, { status: 403 }); } catch (e) {
    if (e instanceof AgentHttpError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
  const loaded = await loadMake(req, ctx);
  if (loaded instanceof Response) return loaded;
  const { make, store } = loaded, isGoogle = readAuthConfig().mode === "google";
  if (isGoogle) store.assertOwner();
  // The checks are read with the delete in one store transaction (BEGIN IMMEDIATE): no save and no render can start
  // between them and the delete.
  const dir = makePath(make.id, "", store.scope).abs, makes = new MakeStore(store);
  const refused = store.transaction((): { status: 404 | 409; error: string } | null => {
    const now = makes.get(make.id);
    if (!now) return { status: 404, error: "unknown make" };
    const why = deleteRefusal(store, now, isGoogle);
    if (why) return { status: 409, error: why };
    makes.delete(now.id);
    return null;
  });
  if (refused) return Response.json({ error: refused.error }, { status: refused.status });
  try { rmSync(dir, { recursive: true, force: true }); } catch { console.warn("make file cleanup failed"); }
  return Response.json({ deleted: make.id });
});
export const OPTIONS = scopedOptions(path);
