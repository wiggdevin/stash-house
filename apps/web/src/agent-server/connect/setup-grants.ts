/** Workspace setup previews and invitation-only grants (in memory, SHA-256 tokens only). */
import { commitWorkspaceSetup, getStore, isStoreAccessError, WorkspaceSetupError, type Store } from "@stash/data";
import { SetupToolError, type SetupMcpHandlers } from "@stash/agent/remote";
import { appPath, type StoreScope } from "@stash/schema";
import { SETUP_GRANT_MS, SETUP_PREVIEW_MS, type SetupPlan, type SetupReplies, type SetupResult, type SetupStatus } from "@/contracts/workspace-setup";
import { loopbackCaller, personalScope, sameScope, SETUP_DESTINATION, setupEnabled, setupEvidence } from "./setup-plan";
import { bearerHash, ConnectError, enterGrantQueue, makeToken, newId, pruneKept, sha256, unref, type GrantQueue } from "./shared";

const KEEP_MS = 24 * 60 * 60_000, OWNER_PREVIEWS = 3, ALL_PREVIEWS = 32, OWNER_OPEN = 3, ALL_OPEN = 24, OWNER_KEPT = 10, ALL_KEPT = 128;
const STALE = "The approved picks changed after approval, so nothing was written. Ask the owner for a new preview.";
const COUNT = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const ID = /^[A-Za-z0-9_-]{1,200}$/;

type Timer = ReturnType<typeof setTimeout>;
type Preview = { requestId: string; ownerHash: string; scope: StoreScope; plan: SetupPlan; titles: string[]; digest: string; expires: number; timer?: Timer };
type Grant = GrantQueue & {
  requestId: string; ownerHash: string; scope: StoreScope; store: Store | null; plan: SetupPlan; digest: string;
  created: number; expires: number; status: SetupStatus["status"]; result: SetupResult | null; tokenHash: string | null; timer?: Timer;
};
type State = { previews: Map<string, Preview>; expired: Map<string, string>; grants: Map<string, Grant>; seq: number };

const KEY = Symbol.for("stash.v2.workspace-setups");
const g = globalThis as typeof globalThis & { [KEY]?: State };
const state = (): State => (g[KEY] ??= { previews: new Map(), expired: new Map(), grants: new Map(), seq: 0 });
const open = (x: Grant) => x.tokenHash !== null;

function dropPreview(p: Preview) {
  if (p.timer) clearTimeout(p.timer);
  if (state().previews.get(p.requestId) === p) state().previews.delete(p.requestId);
}
function expirePreview(p: Preview) {
  dropPreview(p);
  const { expired } = state();
  expired.set(p.requestId, p.ownerHash);
  if (expired.size > ALL_PREVIEWS) expired.delete(expired.keys().next().value!);
}
function end(x: Grant, status: "expired" | "revoked" | "stale") {
  x.tokenHash = null; x.store = null;
  if (x.status === "waiting") x.status = status;
}
function forget(x: Grant) {
  if (x.timer) clearTimeout(x.timer);
  if (state().grants.get(x.requestId) === x) state().grants.delete(x.requestId);
}
function sweep() {
  const now = Date.now();
  for (const x of state().grants.values()) {
    if (x.expires + KEEP_MS <= now) forget(x);
    else if (x.expires <= now) end(x, "expired");
    else if (x.tokenHash !== null && (!x.store || getStore(x.scope) !== x.store)) end(x, "stale");
  }
}
const publicStatus = (x: Grant): SetupStatus => ({
  requestId: x.requestId, agentName: x.plan.agentName, client: x.plan.client, boardTitle: x.plan.boardTitle,
  canvasTitle: x.plan.canvasTitle, count: x.plan.picks.length, expires: x.expires, status: x.status, result: x.result,
});
function ownerStore(scope: StoreScope): Store {
  const store = getStore(scope);
  try { store.assertOwner(); } catch (e) {
    if (isStoreAccessError(e)) throw new ConnectError(403, "Only the workspace owner can set up a workspace.");
    throw e;
  }
  return store;
}

export function previewSetup(owner: string, scope: StoreScope, plan: SetupPlan, signal: AbortSignal): SetupReplies["setupPreview"] {
  const { titles, digest } = setupEvidence(ownerStore(scope), scope, plan);
  if (signal.aborted) throw new ConnectError(409, "Preview cancelled");
  const { previews, grants } = state();
  const mine = [...previews.values()].filter((p) => p.ownerHash === owner);
  for (const p of mine.slice(0, Math.max(0, mine.length - OWNER_PREVIEWS + 1))) dropPreview(p);
  if (previews.size >= ALL_PREVIEWS) throw new ConnectError(429, "Too many open setup previews; try again shortly");
  let requestId = newId();
  while (previews.has(requestId) || grants.has(requestId)) requestId = newId();
  const p: Preview = { requestId, ownerHash: owner, scope, plan, titles, digest, expires: Date.now() + SETUP_PREVIEW_MS };
  p.timer = unref(setTimeout(() => expirePreview(p), SETUP_PREVIEW_MS));
  previews.set(requestId, p);
  return { preview: { requestId, plan, titles, destination: SETUP_DESTINATION, expires: p.expires } };
}

function checkOpenCaps(owner: string) {
  sweep();
  const liveGrants = [...state().grants.values()].filter(open);
  const mine = liveGrants.filter((x) => x.ownerHash === owner);
  const limited = mine.length >= OWNER_OPEN ? mine : liveGrants.length >= ALL_OPEN ? liveGrants : null;
  if (!limited) return;
  const minutes = Math.max(1, Math.ceil((Math.min(...limited.map((x) => x.expires)) - Date.now()) / 60_000));
  const cancel = mine.some((x) => x.status === "waiting") ? " You can also revoke a waiting invitation in Connect." : "";
  throw new ConnectError(429, `Setup invitations are at capacity. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.${cancel}`);
}

export function approveSetup(owner: string, scope: StoreScope, requestId: string, signal: AbortSignal): SetupReplies["setupApprove"] {
  const p = state().previews.get(requestId);
  if (!p && state().expired.get(requestId) === owner) throw new ConnectError(410, "The preview expired. Preview again.");
  if (!p || p.ownerHash !== owner || !sameScope(p.scope, scope)) throw new ConnectError(404, "Preview not found; preview again");
  const assertCurrent = () => {
    if (p.expires <= Date.now()) { expirePreview(p); throw new ConnectError(410, "The preview expired. Preview again."); }
    if (signal.aborted) { dropPreview(p); throw new ConnectError(409, "Approval cancelled. Preview again."); }
  };
  assertCurrent();
  checkOpenCaps(owner);
  dropPreview(p);
  const store = ownerStore(scope);
  let digest: string | null = null;
  try { digest = setupEvidence(store, scope, p.plan).digest; } catch (e) { if (!(e instanceof ConnectError)) throw e; }
  assertCurrent();
  if (digest !== p.digest) throw new ConnectError(409, "The selection changed since the preview; preview again");
  const token = makeToken();
  const x: Grant = {
    requestId, ownerHash: owner, scope, store, plan: p.plan, digest: p.digest, created: ++state().seq,
    expires: Date.now() + SETUP_GRANT_MS, status: "waiting", result: null, tokenHash: sha256(token), requests: 0, calls: 0, queued: 0,
  };
  x.timer = unref(setTimeout(() => { end(x, "expired"); x.timer = unref(setTimeout(() => forget(x), KEEP_MS)); }, SETUP_GRANT_MS));
  state().grants.set(requestId, x);
  pruneKept(state().grants, owner, OWNER_KEPT, ALL_KEPT, open, forget);
  return { setup: publicStatus(x), token };
}

export function cancelSetup(owner: string, requestId: string): SetupReplies["setupCancel"] {
  sweep();
  const p = state().previews.get(requestId);
  if (p && p.ownerHash === owner) { dropPreview(p); return { cancelled: true }; }
  const x = state().grants.get(requestId);
  if (!x || x.ownerHash !== owner) throw new ConnectError(404, "Setup not found");
  end(x, "revoked");
  return { cancelled: true };
}

export function listSetups(owner: string): SetupReplies["setupList"] {
  sweep();
  return { setups: [...state().grants.values()].filter((x) => x.ownerHash === owner).sort((a, b) => b.created - a.created).map(publicStatus) };
}

export function findSetupGrant(req: Request): Grant | null {
  if (!setupEnabled() || !loopbackCaller(req)) return null;
  const digest = bearerHash(req);
  if (!digest) return null;
  sweep();
  for (const x of state().grants.values()) if (x.tokenHash === digest) return x;
  return null;
}

function live(x: Grant): boolean {
  sweep();
  if (!setupEnabled() || state().grants.get(x.requestId) !== x || x.tokenHash === null || x.store === null) return false;
  if (x.expires <= Date.now() || (x.status !== "waiting" && x.status !== "completed")) return false;
  try { return sameScope(personalScope(), x.scope) && getStore(x.scope) === x.store; } catch { return false; }
}

export async function beginSetupMcp(req: Request, x: Grant, isCall: boolean) {
  const release = await enterGrantQueue(req, x, isCall, () => live(x));
  return { release, handlers: setupHandlers(x, req.signal) };
}

function setupHandlers(x: Grant, signal: AbortSignal): SetupMcpHandlers {
  const access = () => {
    if (signal.aborted) throw new SetupToolError("Request cancelled.");
    if (!live(x)) throw new SetupToolError("This setup permission has ended.");
  };
  const guard = (phase: "access" | "picks") => {
    access();
    if (phase !== "picks") return;
    if (x.result) throw new SetupToolError("The earlier setup result is missing, so it was not created again. Ask the owner to check Stash House.");
    let digest: string | null = null;
    try { digest = setupEvidence(x.store!, x.scope, x.plan).digest; } catch (e) { if (!(e instanceof ConnectError)) throw e; }
    if (digest !== x.digest) { end(x, "stale"); throw new SetupToolError(STALE); }
  };
  return {
    run() {
      access();
      let out: { requestId: string; boardId: string; canvasId: string; added: number; existing: number };
      try {
        out = commitWorkspaceSetup(x.store!, {
          requestId: x.requestId, approvalDigest: x.digest, expires: x.expires,
          boardTitle: x.plan.boardTitle, canvasTitle: x.plan.canvasTitle, picks: x.plan.picks,
        }, guard);
      } catch (e) {
        if (e instanceof SetupToolError) throw e;
        if (e instanceof WorkspaceSetupError) {
          if (e.status === 410) { end(x, "expired"); throw new SetupToolError("This setup permission has expired."); }
          if (e.status === 409) { end(x, "stale"); throw new SetupToolError(x.result ? "The recorded setup result no longer matches." : STALE); }
          throw new SetupToolError(e.status === 403 ? "Only the workspace owner's approved setup can run." : "The approved setup could not be used.");
        }
        if (isStoreAccessError(e)) throw new SetupToolError("Only the workspace owner's approved setup can run.");
        throw e;
      }
      if (out.requestId !== x.requestId || !ID.test(out.boardId) || !ID.test(out.canvasId) || !COUNT(out.added) || !COUNT(out.existing)) throw new Error("invalid setup receipt");
      const result: SetupResult = {
        requestId: x.requestId, added: out.added, existing: out.existing,
        board: { id: out.boardId, href: appPath(`/b/${encodeURIComponent(out.boardId)}`, x.scope) },
        canvas: { id: out.canvasId, href: appPath(`/canvas/${encodeURIComponent(out.canvasId)}`, x.scope) },
      };
      if (x.result) {
        if (JSON.stringify(x.result) !== JSON.stringify(result)) throw new SetupToolError("The recorded setup result no longer matches.");
        return x.result;
      }
      x.result = result; x.status = "completed";
      return result;
    },
  };
}

export function setupStatsForTests() {
  const { previews, grants } = state();
  return { previews: previews.size, grants: grants.size, queued: [...grants.values()].reduce((n, x) => n + x.queued, 0) };
}
export function setupGrantStoreForTests(requestId: string, store: Store | null) {
  const x = state().grants.get(requestId);
  if (x) x.store = store;
}
export function simulateSetupRestartForTests() {
  const s = g[KEY];
  if (s) {
    for (const p of s.previews.values()) if (p.timer) clearTimeout(p.timer);
    for (const x of s.grants.values()) if (x.timer) clearTimeout(x.timer);
  }
  delete g[KEY];
}
