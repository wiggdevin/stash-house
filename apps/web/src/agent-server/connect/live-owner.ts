/** Live canvas read/publish glue for the Connect routes. */
import { record } from "../telemetry";
import { getIdentityStore, getStore, hasCanvasDocument, PERSONAL_WORKSPACE_ID } from "@stash/data";
import type { LiveReader } from "@stash/agent/remote";
import { LIVE_TOOL, LIVE_WAIT_MAX_MS, type LivePublish, type LivePublishReply } from "@/contracts/live-canvas";
import { requestStoreScope } from "@/lib/auth/context";
import { authenticate, claimLiveWait, existingOwner, hasLivePairing, type LiveConnection } from "./broker";
import { LiveSequenceError, liveGoal, publishLive, readLive, setLiveGoal, waitLive, type LiveKey } from "./live-state";
import { loopbackCaller, personalScope, sameScope, setupEnabled } from "./setup-plan";
import { ConnectError } from "./shared";

function assertPersonalCanvas(req: Request, canvasId: string, refused: string): string {
  if (!hasCanvasDocument(getIdentityStore(), { workspaceId: PERSONAL_WORKSPACE_ID, canvasId, subdocGuid: null })) throw new ConnectError(403, refused);
  let scope;
  try { scope = requestStoreScope(req); } catch { throw new ConnectError(403, refused); }
  const personal = personalScope();
  if (scope.role !== "owner" || !sameScope({ workspaceId: scope.workspaceId, userId: scope.userId }, personal)) throw new ConnectError(403, refused);
  try { getStore(personal).assertCanvasReference(canvasId); } catch { throw new ConnectError(403, refused); }
  return personal.workspaceId;
}

function assertLiveOwner(req: Request, canvasId: string, refused: string) {
  if (!setupEnabled() || !loopbackCaller(req)) throw new ConnectError(403, refused);
  const owner = existingOwner(req);
  if (!owner || !hasLivePairing(owner, canvasId)) throw new ConnectError(403, refused);
  return { workspaceId: assertPersonalCanvas(req, canvasId, refused), owner, canvasId };
}

export function publishOwner(req: Request, input: LivePublish): LivePublishReply {
  const key = assertLiveOwner(req, input.canvasId, "Live canvas publish is not allowed here");
  const { action: _a, canvasId: _c, ...tab } = input;
  try { return { accepted: true, cursor: publishLive(key, tab).cursor }; } catch (e) {
    if (e instanceof LiveSequenceError) throw new ConnectError(409, "Older or repeated live canvas sequence");
    throw e;
  }
}

export function registeredPersonalCanvas(canvasId: string): boolean {
  if (!hasCanvasDocument(getIdentityStore(), { workspaceId: PERSONAL_WORKSPACE_ID, canvasId, subdocGuid: null })) return false;
  try { getStore(personalScope()).assertCanvasReference(canvasId); return true; } catch { return false; }
}

export function assertObserverRequest(req: Request, canvasId: string): void {
  const refused = "Canvas observer is not allowed here";
  if (!setupEnabled() || !loopbackCaller(req)) throw new ConnectError(403, refused);
  assertPersonalCanvas(req, canvasId, refused);
}

export function setGoalOwner(req: Request, input: { canvasId: string; goal: string }): { goal: string | null } {
  const key = assertLiveOwner(req, input.canvasId, "Canvas goal is not allowed here");
  setLiveGoal(key, input.goal);
  return { goal: liveGoal(key) };
}

function liveKey(req: Request, c: LiveConnection): LiveKey | null {
  if (!c.live || c.kind !== "mcp" || c.scope.type !== "canvas" || !setupEnabled() || !loopbackCaller(req)) return null;
  return { workspaceId: personalScope().workspaceId, owner: c.ownerHash, canvasId: c.scope.canvasId };
}

export function liveReaderFor(req: Request, c: LiveConnection): LiveReader | undefined {
  const key = liveKey(req, c);
  if (!key) return undefined;
  const start = Date.now();
  return (opts) => {
    let now: unknown = null;
    try { now = authenticate(req, "mcp"); } catch {}
    const again = now === c && !req.signal.aborted ? liveKey(req, c) : null;
    if (!again || again.workspaceId !== key.workspaceId || again.owner !== key.owner || again.canvasId !== key.canvasId) {
      throw new ConnectError(401, "Connection is expired or revoked");
    }
    const result = { ...readLive(again, opts), task: c.task ?? null, goal: liveGoal(again) };
    if ("id" in c && typeof c.id === "string") { const cid = c.id; record((log) => log.tool(cid, LIVE_TOOL, Date.now() - start)); }
    return result;
  };
}

export function liveWaitOf(body: unknown): { waitMs: number; since?: string } | null {
  const b = body as { method?: unknown; params?: { name?: unknown; arguments?: { waitMs?: unknown; since?: unknown } } };
  if (b?.method !== "tools/call" || b.params?.name !== LIVE_TOOL) return null;
  const { waitMs, since } = b.params.arguments ?? {};
  if (typeof waitMs !== "number" || !Number.isInteger(waitMs) || waitMs < 1 || waitMs > LIVE_WAIT_MAX_MS) return null;
  if (since !== undefined && (typeof since !== "string" || since.length > 40)) return null;
  return { waitMs, ...(since === undefined ? {} : { since }) };
}

export async function waitForLive(req: Request, wait: { waitMs: number; since?: string }): Promise<boolean> {
  const c = authenticate(req, "mcp"), key = liveKey(req, c);
  if (!key) return false;
  const release = claimLiveWait(c);
  try { await waitLive(key, wait.since, Math.min(wait.waitMs, c.expires - Date.now()), c.id, req.signal); }
  finally { release(); }
  if (req.signal.aborted) throw new ConnectError(409, "Request cancelled");
  return true;
}
