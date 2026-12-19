import { openPlaceProblem } from "@stash/schema";
import { getIdentityStore, getStore, mintSyncGrant, requireCanvasPhase, type GrantActor } from "@stash/data";
import { canvasDocName } from "@stash/doc/names";
import { requestContext, requestStoreScope, RequestScopeError } from "@/lib/auth/context";
import { scopedOptions, scopedRoute } from "@/lib/api-kit";
import { readAuthConfig } from "@/lib/auth/config";

const path = "/api/canvases/[canvasId]/sync-grant";
const grantHandler = scopedRoute(path, "POST", async (req: Request, { params }: { params: Promise<{ canvasId: string }> }) => {
  const cfg = readAuthConfig(), mode = cfg.mode, scope = requestStoreScope(req);
  if (mode === "open" && openPlaceProblem(cfg.remote ?? {}, { headers: req.headers, method: req.method }, "grant")) throw new RequestScopeError(403);
  const identity = getIdentityStore();
  requireCanvasPhase(identity);
  const { canvasId } = await params;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(canvasId)) return Response.json({ error: "not found" }, { status: 404 });
  getStore(scope).assertCanvasReference(canvasId);
  let authority: Pick<GrantActor, "sessionId" | "purpose" | "runId">;
  if (mode === "open") authority = { sessionId: null, purpose: "browser", runId: null };
  else {
    const actor = requestContext(req);
    if (actor.credentialKind === "run") {
      if (actor.canvasId !== canvasId) throw new RequestScopeError(403);
      authority = { sessionId: actor.sessionId, purpose: "run", runId: actor.runId };
    } else if (actor.credentialKind === "session") authority = { sessionId: actor.sessionId, purpose: "browser", runId: null };
    else throw new RequestScopeError(403);
  }
  const grant = mintSyncGrant(identity, { ...scope, canvasId, ...authority, jobId: null }, mode);
  if (!grant) throw new RequestScopeError(403);
  return Response.json({ ...grant, documentName: canvasDocName(scope.workspaceId, canvasId) }, { headers: { "Cache-Control": "no-store" } });
});
export async function POST(req: Request, context: { params: Promise<{ canvasId: string }> }) {
  const res = await grantHandler(req, context);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
export const OPTIONS = scopedOptions(path);
