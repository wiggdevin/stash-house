import { record } from "../telemetry";
/**
 * Live canvas read glue for the Connect routes. A publish comes from the browser owner's existing cookie on a loopback
 * personal-owner request, for a canvas it has an enabled live pairing on. A read comes from that pairing's own
 * authenticated connection. Neither path mints an owner, sets a cookie or returns the owner hash.
 */
import { getIdentityStore, getStore, hasCanvasDocument, PERSONAL_WORKSPACE_ID } from "@stash/data";
import type { LiveReader } from "@stash/agent/remote";
import type { LivePublish, LivePublishReply } from "@/contracts/live-canvas";
import { requestStoreScope } from "@/lib/auth/context";
import { LIVE_TOOL, LIVE_WAIT_MAX_MS } from "@/contracts/live-canvas";
import { authenticate, claimLiveWait, ConnectError, existingOwner, hasLivePairing, type LiveConnection } from "./broker";
import { LiveSequenceError, liveGoal, publishLive, readLive, setLiveGoal, waitLive, type LiveKey } from "./live-state";
import { loopbackCaller, personalScope, sameScope, setupEnabled } from "./setup-plan";

const REFUSED = "Live canvas publish is not allowed here";

/** Records one tab's selection. Every eligibility failure gives the same 403. */
export function publishOwner(req: Request, input: LivePublish): LivePublishReply {
  if (!setupEnabled() || !loopbackCaller(req)) throw new ConnectError(403, REFUSED);
  // Cookie and pairing first: both are in memory, so a refused publish never resolves (and so never creates) the
  // personal owner. A live pairing exists only after the Connect flow already resolved that owner.
  const owner = existingOwner(req);
  if (!owner || !hasLivePairing(owner, input.canvasId)) throw new ConnectError(403, REFUSED);
  // A canvas the sync server never registered is refused before the owner is resolved (read only, creates nothing).
  if (!hasCanvasDocument(getIdentityStore(), { workspaceId: PERSONAL_WORKSPACE_ID, canvasId: input.canvasId, subdocGuid: null })) {
    throw new ConnectError(403, REFUSED);
  }
  let scope;
  try { scope = requestStoreScope(req); } catch { throw new ConnectError(403, REFUSED); }
  const personal = personalScope();
  if (scope.role !== "owner" || !sameScope({ workspaceId: scope.workspaceId, userId: scope.userId }, personal)) throw new ConnectError(403, REFUSED);
  try { getStore(personal).assertCanvasReference(input.canvasId); } catch { throw new ConnectError(403, REFUSED); }
  const { action: _a, canvasId, ...tab } = input;
  try {
    return { accepted: true, cursor: publishLive({ workspaceId: personal.workspaceId, owner, canvasId }, tab).cursor };
  } catch (e) {
    if (e instanceof LiveSequenceError) throw new ConnectError(409, "Older or repeated live canvas sequence");
    throw e;
  }
}

/**
 * The request conditions shared by observer creation and goal edits, after the in-memory checks: a canvas the sync
 * server registered, a personal owner request, and a canvas the personal store knows. Any failure gives `refused`.
 */
function assertPersonalCanvas(req: Request, canvasId: string, refused: string): string {
  if (!hasCanvasDocument(getIdentityStore(), { workspaceId: PERSONAL_WORKSPACE_ID, canvasId, subdocGuid: null })) throw new ConnectError(403, refused);
  let scope;
  try { scope = requestStoreScope(req); } catch { throw new ConnectError(403, refused); }
  const personal = personalScope();
  if (scope.role !== "owner" || !sameScope({ workspaceId: scope.workspaceId, userId: scope.userId }, personal)) throw new ConnectError(403, refused);
  try { getStore(personal).assertCanvasReference(canvasId); } catch { throw new ConnectError(403, refused); }
  return personal.workspaceId;
}

/** The canvas is registered with the sync server and known to the personal store (no request scope: a bearer call). */
export function registeredPersonalCanvas(canvasId: string): boolean {
  if (!hasCanvasDocument(getIdentityStore(), { workspaceId: PERSONAL_WORKSPACE_ID, canvasId, subdocGuid: null })) return false;
  try { getStore(personalScope()).assertCanvasReference(canvasId); return true; } catch { return false; }
}

/** An observer may be created only on a loopback personal request in open mode, for a registered personal canvas. */
export function assertObserverRequest(req: Request, canvasId: string): void {
  const refused = "Canvas observer is not allowed here";
  if (!setupEnabled() || !loopbackCaller(req)) throw new ConnectError(403, refused);
  assertPersonalCanvas(req, canvasId, refused);
}

/**
 * Sets or clears the owner's shared goal on one canvas: the owner's existing cookie with an eligible (live or observer)
 * pairing there, under the same request conditions as creating one. Never mints an owner or a cookie.
 */
export function setGoalOwner(req: Request, input: { canvasId: string; goal: string }): { goal: string | null } {
  const refused = "Canvas goal is not allowed here";
  if (!setupEnabled() || !loopbackCaller(req)) throw new ConnectError(403, refused);
  const owner = existingOwner(req);
  if (!owner || !hasLivePairing(owner, input.canvasId)) throw new ConnectError(403, refused);
  const workspaceId = assertPersonalCanvas(req, input.canvasId, refused);
  const key = { workspaceId, owner, canvasId: input.canvasId };
  setLiveGoal(key, input.goal);
  return { goal: liveGoal(key) };
}

function liveKey(req: Request, c: LiveConnection): LiveKey | null {
  if (!c.live || c.kind !== "mcp" || c.scope.type !== "canvas" || !setupEnabled() || !loopbackCaller(req)) return null;
  return { workspaceId: personalScope().workspaceId, owner: c.ownerHash, canvasId: c.scope.canvasId };
}

/** The live reader for an enabled canvas MCP pairing on a loopback personal request; otherwise none (no tool). */
export function liveReaderFor(req: Request, c: LiveConnection): LiveReader | undefined {
  const key = liveKey(req, c);
  if (!key) return undefined;
  // Runs after the document load, immediately before any shared state is read: the same pairing must still be present
  // and unexpired (authenticate sweeps expired ones), still live, on the same key. Otherwise no live payload. The task
  // and the goal are read here too, so an edit shows on the next read.
  const start = Date.now();
  return (opts) => {
    let now: unknown = null;
    try { now = authenticate(req, "mcp"); } catch { /* revoked or expired */ }
    const again = now === c && !req.signal.aborted ? liveKey(req, c) : null;
    if (!again || again.workspaceId !== key.workspaceId || again.owner !== key.owner || again.canvasId !== key.canvasId) {
      throw new ConnectError(401, "Connection is expired or revoked");
    }
    const result = { ...readLive(again, opts), task: c.task ?? null, goal: liveGoal(again) };
    if ("id" in c && typeof c.id==="string") {
      const id = c.id;
      record(log=>log.tool(id,LIVE_TOOL,Date.now()-start));
    }
    return result;
  };
}

/** A get_live_canvas call with a valid waitMs, read from the raw JSON-RPC body before any queue. */
export function liveWaitOf(body: unknown): { waitMs: number; since?: string } | null {
  const b = body as { method?: unknown; params?: { name?: unknown; arguments?: { waitMs?: unknown; since?: unknown } } };
  if (b?.method !== "tools/call" || b.params?.name !== LIVE_TOOL) return null;
  const { waitMs, since } = b.params.arguments ?? {};
  if (typeof waitMs !== "number" || !Number.isInteger(waitMs) || waitMs < 1 || waitMs > LIVE_WAIT_MAX_MS) return null;
  if (since !== undefined && (typeof since !== "string" || since.length > 40)) return null;
  return { waitMs, ...(since === undefined ? {} : { since }) };
}

/**
 * Waits for the pairing's live canvas to change, outside the connection FIFO and the canvas lock, so it blocks no
 * write. One wait per connection; never past the pairing's expiry. The caller then goes through beginMcp, which
 * authorizes again. Returns whether a wait was charged (the read after it is not counted as a tool call).
 */
export async function waitForLive(req: Request, wait: { waitMs: number; since?: string }): Promise<boolean> {
  const c = authenticate(req, "mcp");
  const key = liveKey(req, c);
  if (!key) return false;
  const release = claimLiveWait(c);
  try { await waitLive(key, wait.since, Math.min(wait.waitMs, c.expires - Date.now()), c.id, req.signal); }
  finally { release(); }
  if (req.signal.aborted) throw new ConnectError(409, "Request cancelled");
  return true;
}
