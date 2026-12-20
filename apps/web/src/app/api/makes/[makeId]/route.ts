import { rmSync } from "node:fs";
import { z } from "zod";
import { MakeStore, hasActiveRenderForMake, latestRenderJob, makePath, type Store } from "@stash/data";
import { makeFrames } from "@stash/doc";
import { MakeResponseSchema, isRenderActive, type Make } from "@stash/schema";
import { CanvasPeerError, openCanvasPeerGrant, runCanvasPeerGrant, withCanvasPeer } from "@/agent-server/canvas-peer";
import { agentRunOf, AgentHttpError } from "@/agent-server/errors";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, loadMake, parseJson, scopedOptions } from "@/lib/api-kit";

const path = "/api/makes/[makeId]";
type Ctx = { params: Promise<{ makeId: string }> };
const PatchSchema = z.strictObject({ title: z.string().trim().min(1).max(200) });

/**
 * For an agent run's request (the agent run header), the frames on the make's canvas that link the make, read as the
 * sync server holds the canvas now; null for any other request. A run deletes a make only to take back one it made and
 * could not finish, after it read the canvas; a person can link a frame to that make right after that read, and the make
 * is then that frame's. So the route reads the canvas again at the request and refuses while any frame links the make.
 * A run reads through its run grant in Google mode, through the server's own grant in open mode. An owner's own request
 * (no client sends one today) deletes as before.
 */
async function linkingFrames(req: Request, make: Make, isGoogle: boolean): Promise<string[] | null> {
  const runId = agentRunOf(req);
  if (!runId) return null;
  const grant = isGoogle ? runCanvasPeerGrant(runId, make.canvasId) : openCanvasPeerGrant(make.canvasId);
  return withCanvasPeer(grant.documentName, (doc) => makeFrames(doc, make.id).map((f) => f.id), { token: grant.token });
}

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
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  const loaded = await loadMake(req, ctx);
  if (loaded instanceof Response) return loaded;
  const { make, store } = loaded, isGoogle = readAuthConfig().mode === "google";
  if (isGoogle) store.assertOwner();
  const early = deleteRefusal(store, make, isGoogle);
  if (early) return Response.json({ error: early }, { status: 409 });
  let linked: string[] | null;
  try { linked = await linkingFrames(req, make, isGoogle); } catch (e) {
    if (e instanceof AgentHttpError) return Response.json({ error: e.message }, { status: e.status });
    if (e instanceof CanvasPeerError) return Response.json({ error: "could not read the make's canvas to check which frames link it" }, { status: 503 });
    throw e;
  }
  if (linked?.length) return Response.json({ error: `${linked.length > 1 ? `frames ${linked.join(", ")} link` : `frame ${linked[0]} links`} this make; unlink or delete ${linked.length > 1 ? "them" : "it"} first` }, { status: 409 });
  // The checks are read again with the delete in one store transaction (BEGIN IMMEDIATE): a save or a render queued after
  // the checks above, while the canvas was read say, is seen here, and none can start between these checks and the delete.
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
