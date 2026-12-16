/**
 * #14 workspace setup state: one-use owner previews and invitation-only grants for one approved setup. In memory
 * only, so a restart ends every preview and grant. Raw invitation tokens are never stored (SHA-256 only), logged or
 * listed. Kept apart from broker.ts and review-grants.ts so no pairing or review can reach setup_workspace.
 *
 * A grant is bound to its owner, its request ID, the approved plan and digest, and the exact Store instance it was
 * approved on. Every tool call, replays included, rechecks it before the data commit and again inside it. A completed
 * setup keeps its result for the owner; its token keeps replaying that result until the fixed expiry or a cancel.
 */
import { createHash, randomBytes } from "node:crypto";
import { commitWorkspaceSetup, getStore, isStoreAccessError, WorkspaceSetupError, type Store } from "@stash/data";
import { SetupToolError, type SetupMcpHandlers } from "@stash/agent/remote";
import { appPath, type StoreScope } from "@stash/schema";
import {
  SETUP_GRANT_MS, SETUP_PREVIEW_MS, type SetupPlan, type SetupPreview, type SetupReplies, type SetupResult, type SetupStatus,
} from "@/contracts/workspace-setup";
import { ConnectError } from "./broker";
import { loopbackCaller, personalScope, sameScope, SETUP_DESTINATION, setupEnabled, setupEvidence } from "./setup-plan";

/** Finished setups stay listable for the owner cookie's lifetime after expiry, then are forgotten. */
const KEEP_MS = 24 * 60 * 60_000;
const OWNER_PREVIEWS = 3;
const ALL_PREVIEWS = 32;
/** Open tokens (waiting, or completed and still replayable) per owner and in total. */
const OWNER_OPEN = 3;
const ALL_OPEN = 24;
const OWNER_KEPT = 10;
const ALL_KEPT = 128;
const GRANT_QUEUE = 4;
const GRANT_REQUESTS = 40;
const GRANT_CALLS = 10;
const STALE = "The approved picks changed after approval, so nothing was written. Ask the owner for a new preview.";

type Timer = ReturnType<typeof setTimeout>;
type Preview = {
  requestId: string; ownerHash: string; scope: StoreScope; plan: SetupPlan; titles: string[]; digest: string; expires: number; timer?: Timer;
};
type Grant = {
  requestId: string; ownerHash: string; scope: StoreScope; store: Store | null; plan: SetupPlan; digest: string;
  created: number; expires: number; status: SetupStatus["status"]; result: SetupResult | null; tokenHash: string | null;
  requests: number; calls: number; queued: number; tail?: Promise<void>; timer?: Timer;
};
type State = { previews: Map<string, Preview>; expired: Map<string, string>; grants: Map<string, Grant>; seq: number };

const KEY = Symbol.for("stash.v2.workspace-setups");
const g = globalThis as typeof globalThis & { [KEY]?: State };
const state = (): State => (g[KEY] ??= { previews: new Map(), expired: new Map(), grants: new Map(), seq: 0 });
const newId = () => randomBytes(16).toString("hex");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const unref = (t: Timer) => { (t as { unref?: () => void }).unref?.(); return t; };

function dropPreview(p: Preview) {
  if (p.timer) clearTimeout(p.timer);
  if (state().previews.get(p.requestId) === p) state().previews.delete(p.requestId);
}
// Keep only the last few expired IDs and owner hashes so a late approval can explain what happened.
function expirePreview(p: Preview) {
  dropPreview(p);
  const { expired } = state();
  expired.set(p.requestId, p.ownerHash);
  if (expired.size > ALL_PREVIEWS) expired.delete(expired.keys().next().value!);
}
/** Ends the token. A completed setup keeps its status and result; a waiting one becomes `status`. */
function end(x: Grant, status: "expired" | "revoked" | "stale") {
  x.tokenHash = null;
  x.store = null;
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
/** Still usable by its client: waiting, or completed and replayable. */
const open = (x: Grant) => x.tokenHash !== null;

function publicStatus(x: Grant): SetupStatus {
  return {
    requestId: x.requestId, agentName: x.plan.agentName, client: x.plan.client, boardTitle: x.plan.boardTitle,
    canvasTitle: x.plan.canvasTitle, count: x.plan.picks.length, expires: x.expires, status: x.status, result: x.result,
  };
}

/** The owner's store, checked as the workspace owner. */
function ownerStore(scope: StoreScope): Store {
  const store = getStore(scope);
  try { store.assertOwner(); } catch (e) {
    if (isStoreAccessError(e)) throw new ConnectError(403, "Only the workspace owner can set up a workspace.");
    throw e;
  }
  return store;
}

// ---- Owner actions -----------------------------------------------------------------------------------------------

export function previewSetup(owner: string, scope: StoreScope, plan: SetupPlan, signal: AbortSignal): SetupReplies["setupPreview"] {
  const { titles, digest } = setupEvidence(ownerStore(scope), scope, plan);
  if (signal.aborted) throw new ConnectError(409, "Preview cancelled");
  const { previews, grants } = state();
  // A newer preview replaces the owner's oldest open one; the total stays bounded.
  const mine = [...previews.values()].filter(p => p.ownerHash === owner);
  for (const p of mine.slice(0, Math.max(0, mine.length - OWNER_PREVIEWS + 1))) dropPreview(p);
  if (previews.size >= ALL_PREVIEWS) throw new ConnectError(429, "Too many open setup previews; try again shortly");
  let requestId = newId();
  while (previews.has(requestId) || grants.has(requestId)) requestId = newId();
  const p: Preview = { requestId, ownerHash: owner, scope, plan, titles, digest, expires: Date.now() + SETUP_PREVIEW_MS };
  p.timer = unref(setTimeout(() => expirePreview(p), SETUP_PREVIEW_MS));
  previews.set(requestId, p);
  const preview: SetupPreview = { requestId, plan, titles, destination: SETUP_DESTINATION, expires: p.expires };
  return { preview };
}

function checkOpenCaps(owner: string) {
  sweep();
  const live = [...state().grants.values()].filter(open);
  const mine = live.filter(x => x.ownerHash === owner);
  const limited = mine.length >= OWNER_OPEN ? mine : live.length >= ALL_OPEN ? live : null;
  if (limited) {
    const next = Math.min(...limited.map(x => x.expires));
    const minutes = Math.max(1, Math.ceil((next - Date.now()) / 60_000));
    const cancel = mine.some(x => x.status === "waiting") ? " You can also revoke a waiting invitation in Connect." : "";
    throw new ConnectError(429, `Setup invitations are at capacity. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.${cancel}`);
  }
}

/** Once there is an available slot, consume the preview and recheck every source before issuing the invitation. */
export function approveSetup(owner: string, scope: StoreScope, requestId: string, signal: AbortSignal): SetupReplies["setupApprove"] {
  const p = state().previews.get(requestId);
  if (!p && state().expired.get(requestId) === owner) throw new ConnectError(410, "The preview expired. Preview again.");
  if (!p || p.ownerHash !== owner || !sameScope(p.scope, scope)) throw new ConnectError(404, "Preview not found; preview again");
  function assertCurrent(preview: Preview) {
    if (preview.expires <= Date.now()) {
      expirePreview(preview);
      throw new ConnectError(410, "The preview expired. Preview again.");
    }
    if (signal.aborted) {
      dropPreview(preview);
      throw new ConnectError(409, "Approval cancelled. Preview again.");
    }
  }
  assertCurrent(p);
  checkOpenCaps(owner); // A refusal here keeps the preview.
  dropPreview(p);
  const store = ownerStore(scope);
  let digest: string | null = null;
  try { digest = setupEvidence(store, scope, p.plan).digest; } catch (e) { if (!(e instanceof ConnectError)) throw e; }
  assertCurrent(p);
  if (digest !== p.digest) throw new ConnectError(409, "The selection changed since the preview; preview again");
  const token = randomBytes(32).toString("base64url");
  const x: Grant = {
    requestId, ownerHash: owner, scope, store, plan: p.plan, digest: p.digest, created: ++state().seq,
    expires: Date.now() + SETUP_GRANT_MS, status: "waiting", result: null, tokenHash: hash(token), requests: 0, calls: 0, queued: 0,
  };
  x.timer = unref(setTimeout(() => {
    end(x, "expired");
    x.timer = unref(setTimeout(() => forget(x), KEEP_MS));
  }, SETUP_GRANT_MS));
  state().grants.set(requestId, x);
  prune(owner);
  return { setup: publicStatus(x), token };
}

/** Map order is creation order. Keep usable grants and evict the oldest finished ones first. */
function prune(owner: string) {
  const grants = state().grants;
  const mine = [...grants.values()].filter(x => x.ownerHash === owner);
  let excess = mine.length - OWNER_KEPT;
  for (const x of mine) {
    if (excess <= 0) break;
    if (open(x)) continue;
    forget(x);
    excess--;
  }
  for (const x of grants.values()) {
    if (grants.size <= ALL_KEPT) break;
    if (!open(x)) forget(x);
  }
}

/** Cancels a pending preview, or ends a grant's token. A completed result stays listed. */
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
  return { setups: [...state().grants.values()].filter(x => x.ownerHash === owner).sort((a, b) => b.created - a.created).map(publicStatus) };
}

// ---- The setup client --------------------------------------------------------------------------------------------

function bearerHash(req: Request): string | null {
  const token = req.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  return token ? hash(token) : null;
}

/** The grant a bearer names, or null (the caller then treats the bearer as an ordinary connection token). */
export function findSetupGrant(req: Request): Grant | null {
  if (!setupEnabled() || !loopbackCaller(req)) return null;
  const digest = bearerHash(req);
  if (!digest) return null;
  sweep();
  for (const x of state().grants.values()) if (x.tokenHash !== null && x.tokenHash === digest) return x;
  return null;
}

/** Same owner, same live Store instance, token current, not expired, waiting or replayable. */
function live(x: Grant): boolean {
  sweep();
  if (!setupEnabled() || state().grants.get(x.requestId) !== x || x.tokenHash === null || x.store === null) return false;
  if (x.expires <= Date.now() || (x.status !== "waiting" && x.status !== "completed")) return false;
  try {
    return sameScope(personalScope(), x.scope) && getStore(x.scope) === x.store;
  } catch { return false; }
}

/** Bounded FIFO per invitation. The grant is checked again after the wait, before any tool or discovery runs. */
export async function beginSetupMcp(req: Request, x: Grant, isCall: boolean) {
  if (x.queued >= GRANT_QUEUE) throw new ConnectError(429, "Too many concurrent requests");
  if (x.requests >= GRANT_REQUESTS || (isCall && x.calls >= GRANT_CALLS)) throw new ConnectError(429, "Request limit reached");
  x.requests++; if (isCall) x.calls++;
  const prior = x.tail ?? Promise.resolve();
  let unlock!: () => void;
  const gate = new Promise<void>(resolve => { unlock = resolve; });
  x.tail = prior.then(() => gate);
  x.queued++;
  let released = false;
  const release = () => { if (released) return; released = true; x.queued--; unlock(); };
  await prior;
  if (req.signal.aborted) { release(); throw new ConnectError(409, "Request cancelled"); }
  if (!live(x)) { release(); throw new ConnectError(401, "Connection is expired or revoked"); }
  return { release, handlers: setupHandlers(x, req.signal) };
}

const COUNT = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const ID = /^[A-Za-z0-9_-]{1,200}$/;

function setupHandlers(x: Grant, signal: AbortSignal): SetupMcpHandlers {
  const access = () => {
    if (signal.aborted) throw new SetupToolError("Request cancelled.");
    if (!live(x)) throw new SetupToolError("This setup permission has ended.");
  };
  const guard = (phase: "access" | "picks") => {
    access();
    if (phase !== "picks") return;
    // A setup that already completed must replay its receipt; it is never created a second time.
    if (x.result) throw new SetupToolError("The earlier setup result is missing, so it was not created again. Ask the owner to check Stash House.");
    let digest: string | null = null;
    try { digest = setupEvidence(x.store!, x.scope, x.plan).digest; } catch (e) { if (!(e instanceof ConnectError)) throw e; }
    if (digest !== x.digest) { end(x, "stale"); throw new SetupToolError(STALE); }
  };
  return {
    run() {
      access();
      const store = x.store!;
      let out: { requestId: string; boardId: string; canvasId: string; added: number; existing: number };
      try {
        out = commitWorkspaceSetup(store, {
          requestId: x.requestId, approvalDigest: x.digest, expires: x.expires,
          boardTitle: x.plan.boardTitle, canvasTitle: x.plan.canvasTitle, picks: x.plan.picks,
        }, guard);
      } catch (e) {
        if (e instanceof SetupToolError) throw e;
        if (e instanceof WorkspaceSetupError) {
          if (e.status === 410) { end(x, "expired"); throw new SetupToolError("This setup permission has expired."); }
          if (e.status === 409) { end(x, "stale"); throw new SetupToolError(x.result ? "The recorded setup result no longer matches." : STALE); }
          if (e.status === 403) throw new SetupToolError("Only the workspace owner's approved setup can run.");
          throw new SetupToolError("The approved setup could not be used.");
        }
        if (isStoreAccessError(e)) throw new SetupToolError("Only the workspace owner's approved setup can run.");
        throw e;
      }
      if (out.requestId !== x.requestId || !ID.test(out.boardId) || !ID.test(out.canvasId) || !COUNT(out.added) || !COUNT(out.existing)) {
        throw new Error("invalid setup receipt");
      }
      const result: SetupResult = {
        requestId: x.requestId,
        board: { id: out.boardId, href: appPath(`/b/${encodeURIComponent(out.boardId)}`, x.scope) },
        canvas: { id: out.canvasId, href: appPath(`/canvas/${encodeURIComponent(out.canvasId)}`, x.scope) },
        added: out.added, existing: out.existing,
      };
      if (x.result) {
        if (JSON.stringify(x.result) !== JSON.stringify(result)) throw new SetupToolError("The recorded setup result no longer matches.");
        return x.result;
      }
      // Recorded in the same tick as the commit: a dropped response is recovered by replay or by setupList.
      x.result = result;
      x.status = "completed";
      return result;
    },
  };
}

/** Test hooks. `simulateSetupRestartForTests` drops all state exactly as a new process starts with none. */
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
