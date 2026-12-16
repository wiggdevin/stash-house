/**
 * Observer pixels (2026-12-12): view_live_selection for an observer pairing created with `pixels: true`. One JPEG of
 * the single frame the owner selected in the active tab, drawn by the #13 review renderer (inspect, capture, inspect)
 * from the shared read-only observe peer, never from an ordinary canvas peer.
 *
 * One deadline per call starts at entry: PIXEL_LIMITS.deadlineMs, or less when the pairing expires sooner. It covers the
 * peer wait and the render wait. Before the render: authorize, peer ready, authorize again with the same key, the tab is
 * the active live tab under the same revision-aware election as get_live_canvas, tab revision == caller revision ==
 * peer revision, tab cursor == caller cursor, then the target. During it: a watcher wakes on any change and when the
 * tab's freshness window or the pairing's lifetime ends; once it saw the tab not live or changed, that refusal stands.
 * After it: the peer is still live and on the same revision (checked in the flight), authorize, the tab is still active
 * and fresh with the same cursor and revision, and a last authorize right before the response. Any miss is a typed
 * refusal with fixed text and no image; a caller that may no longer read gets the generic error instead.
 *
 * Cost: single flight per canvas, frame and whole-doc revision (no finished-image cache, nothing on disk). Callers
 * share only the render; each keeps its own checks, deadline, abort and image count. The flight has its own abort and is
 * cancelled when its last caller leaves. One observer capture runs in the whole process; another one is `busy`.
 *
 * view_live_motion (observer-motion.ts) runs through the same caller lifecycle and flights (`serveView`), with its own
 * target, work, failure mapping and metadata; its flights share the one capture slot.
 */
import { createHash } from "node:crypto";
import type * as Y from "yjs";
import { encodeSnapshot, snapshot } from "yjs";
import { get } from "@stash/doc";
import type { PixelOutcome, PixelViewArgs } from "@stash/agent/remote";
import { LIVE_STALE_MS, PIXEL_LIMITS, PIXEL_REFUSALS, type PixelRefusal } from "@/contracts/live-canvas";
import { snapshotFromDoc } from "@/library/server/export/frame-source";
// Read at call time only: some tests mock this module with just the owner-review exports.
import * as review from "./review-frame";
import { ConnectError } from "./broker";
import { readLive, waitLive, type LiveKey, type LiveTabView } from "./live-state";
import { personalScope } from "./setup-plan";

/** A synced read-only copy of the canvas, whether it is still connected, and a release (always called once). */
export type PixelPeer = { doc: Y.Doc; live: () => boolean; release: () => void };
export interface PixelContext {
  /** Re-authorizes the caller (pairing, pixels flag and for motion the motion flag, owner and canvas key, registered canvas); throws when it may not. */
  authorize(): LiveKey;
  /** The caller's request signal. */
  signal: AbortSignal;
  /** The pairing id: revocation and expiry wake its live waits. */
  tag: string;
  /** When the pairing expires (epoch ms). */
  expiresAt(): number;
  /** Takes a document-read permit and a reference on the canvas's shared observe peer, ready to read. */
  openPeer(signal: AbortSignal): Promise<PixelPeer>;
  /** Only a reference on the shared observe peer, no permit: what a render holds while it runs. */
  peerRef(signal: AbortSignal): Promise<PixelPeer>;
  /** The app origin the renderer loads the export page from (loopback). */
  origin: string;
  /** Called once, after the final authorization, when an image is delivered. */
  delivered(): void;
}

type Flight = { key: string; callers: number; ctrl: AbortController; settled: boolean; result: Promise<unknown> };
type State = { flights: Map<string, Flight>; running: number };
const KEY = Symbol.for("stash.v2.observer-pixels");
const g = globalThis as typeof globalThis & { [KEY]?: State };
const state = () => (g[KEY] ??= { flights: new Map(), running: 0 });

/** The refusal codes every view tool has, with the same meaning. */
type Shared = "no_selection" | "stale_revision" | "stale_selection" | "tab_not_live" | "busy" | "render_failed";
/**
 * One observer view tool: how it finds its target in the peer doc and the caller's tab, the shared work a flight does
 * for it (with a guarded reader of the peer doc), how a failed flight maps to a refusal, and the delivered response.
 * `target` runs while the caller holds its peer; its `key` names the flight (callers with equal keys share one).
 */
export interface ViewTool<A extends PixelViewArgs, T, R, C extends string> {
  refusals: Record<C | Shared, string>;
  target(doc: Y.Doc, tab: LiveTabView, args: A, key: LiveKey): { key: string; target: T } | { refusal: C | Shared };
  /** `read` throws unless the peer is live and on the callers' revision; its doc is the shared peer doc. */
  work(target: T, read: () => Y.Doc, signal: AbortSignal): Promise<R>;
  failure(e: unknown): C | Shared;
  success(args: A, tab: LiveTabView, target: T, result: R): { meta: Record<string, unknown>; image: { mimeType: "image/jpeg"; data: string } };
}

const revisionOf = (doc: Y.Doc) => createHash("sha256").update(encodeSnapshot(snapshot(doc))).digest("hex");

/** Throws unless the caller is still authorized for the same workspace, owner and canvas as at entry. */
function reauthorize(ctx: PixelContext, key: LiveKey): void {
  const now = ctx.authorize();
  if (now.workspaceId !== key.workspaceId || now.owner !== key.owner || now.canvasId !== key.canvasId) throw new ConnectError(403, "Canvas observer is not allowed here");
}

type TabCheck = { tab: LiveTabView } | { refusal: Shared; revision?: string };
/**
 * The caller's tab, when it is live (fresh, focused, visible), on the caller's revision, the active tab under the
 * election get_live_canvas uses (latest focus among live tabs on `election`, the peer's revision), with the caller's
 * cursor. Else the refusal, in that order; a revision mismatch with the caller's arguments names the tab's revision.
 */
function checkTab(key: LiveKey, args: PixelViewArgs, election: string): TabCheck {
  const r = readLive(key, { tabId: args.tabId, revision: election });
  const t = r.tabs[0];
  if (!t || !t.fresh || t.focused !== true || t.visible !== true) return { refusal: "tab_not_live" };
  if (t.revision !== args.revision) return { refusal: "stale_revision", revision: t.revision };
  if (t.revision !== election) return { refusal: "stale_revision" };
  if (r.activeTabId !== args.tabId) return { refusal: "tab_not_live" };
  if (t.cursor !== args.cursor) return { refusal: "stale_selection" };
  return { tab: t };
}

type Node = { id: string; type?: string; parentId?: string };
/**
 * Exactly one visible frame, or visible native children of one frame (and nothing else): its id, else a refusal. Reads
 * the first selected node, takes it or its parent as the one candidate frame, and builds one visible copy of it.
 */
function resolveTarget(doc: Y.Doc, tab: LiveTabView): { frameId: string } | { refusal: PixelRefusal } {
  const ids = tab.selectedIds;
  if (tab.overflow > 0) return { refusal: "not_one_frame" };
  if (!ids.length) return { refusal: "no_selection" };
  const first = get<Node>(doc, "artboards", ids[0]!);
  const frameId = first?.type === "frame" ? first.id : first?.parentId;
  const raw = frameId ? snapshotFromDoc(doc, frameId) : null;
  if (!frameId || !raw) return { refusal: "not_one_frame" };
  const snap = review.visibleSnapshot(raw);
  try { review.assertDrawable(snap); } catch { return { refusal: "not_one_frame" }; }
  if (ids.length === 1 && frameId === ids[0]) return { frameId };
  const visible = new Set(snap.children.map((n) => n.id));
  return ids.every((id) => visible.has(id)) ? { frameId } : { refusal: "not_one_frame" };
}

function refusalOf(e: unknown): PixelRefusal {
  if (e instanceof review.NotClearedError) return "not_cleared";
  if (e instanceof ConnectError) {
    if (e.status === 413) return "too_large";
    if (e.status === 409) return "stale_revision";
    if (e.status === 429) return "busy";
    if (e.status === 404) return "not_one_frame";
  }
  return "render_failed";
}

/** Rejects when `signal` aborts, without cancelling `work` (other callers may still use it). */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new ConnectError(409, "Request cancelled"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Starts the work with its own abort and its own peer reference; settles by itself however it ends. */
function startFlight<R>(key: string, ctx: PixelContext, revision: string, work: (read: () => Y.Doc, signal: AbortSignal) => Promise<R>): Flight {
  const s = state();
  const ctrl = new AbortController();
  const flight: Flight = { key, callers: 0, ctrl, settled: false, result: null as unknown as Promise<R> };
  s.running++;
  flight.result = (async () => {
    // Taken synchronously, while the starting caller still holds its own reference: the same peer is reused.
    const peer = await ctx.peerRef(ctrl.signal);
    try {
      // Every read sees the same peer doc, and only while it is the revision the callers read.
      const read = () => {
        if (!peer.live()) throw new ConnectError(503, "The canvas could not be read right now; try again.");
        if (revisionOf(peer.doc) !== revision) throw new ConnectError(409, "The canvas changed.");
        return peer.doc;
      };
      const out = await work(read, ctrl.signal);
      if (!peer.live()) throw new ConnectError(503, "The canvas connection was lost.");
      // The work's last step awaits file reads: an edit during them is caught here, before the peer is released.
      if (revisionOf(peer.doc) !== revision) throw new ConnectError(409, "The canvas changed.");
      return out;
    } finally { peer.release(); }
  })();
  flight.result.catch(() => {}).finally(() => {
    flight.settled = true;
    s.running--;
    if (s.flights.get(key) === flight) s.flights.delete(key);
  });
  s.flights.set(key, flight);
  return flight;
}

/** Joins the flight under `key`, or starts one; null when another observer capture holds the slot. */
function join<R>(ctx: PixelContext, key: string, revision: string, work: (read: () => Y.Doc, signal: AbortSignal) => Promise<R>): { flight: Flight; leave: () => void } | null {
  const s = state();
  let flight = s.flights.get(key);
  if (!flight) {
    if (s.running >= PIXEL_LIMITS.capturesInFlight) return null;
    flight = startFlight(key, ctx, revision, work);
  }
  const own = flight;
  own.callers++;
  let left = false;
  return {
    flight: own,
    leave: () => {
      if (left) return;
      left = true;
      if (--own.callers) return;
      // No caller joins a cancelled flight.
      if (s.flights.get(key) === own) s.flights.delete(key);
      if (!own.settled) own.ctrl.abort();
    },
  };
}

/**
 * During the work: aborts `invalid` when the pairing is revoked or expires, or the tab stops being live and active or
 * changes its selection, view or revision. A heartbeat does not move the cursor and does not wake a wait, so each wait
 * also ends when the tab's freshness window would close (an on-time heartbeat extends it) or the pairing expires. The
 * first refusal seen is kept in `lost`: a tab that recovers later does not undo it.
 */
function watch(ctx: PixelContext, key: LiveKey, args: PixelViewArgs, invalid: AbortController, done: AbortSignal): { lost: Exclude<TabCheck, { tab: LiveTabView }> | null } {
  const seen: { lost: Exclude<TabCheck, { tab: LiveTabView }> | null } = { lost: null };
  void (async () => {
    while (!done.aborted && !invalid.signal.aborted) {
      const since = readLive(key, {}).cursor;
      const now = checkTab(key, args, args.revision);
      if ("refusal" in now) { seen.lost = now; return invalid.abort(); }
      const ms = Math.min(LIVE_STALE_MS - now.tab.ageMs, ctx.expiresAt() - Date.now(), PIXEL_LIMITS.deadlineMs);
      await waitLive(key, since, Math.max(1, ms), ctx.tag, done);
      if (done.aborted) return;
      try { reauthorize(ctx, key); } catch { return invalid.abort(); }
    }
  })();
  return seen;
}

/** Serves one call of a view tool. Throws (no code) when the caller is not authorized at any boundary. */
export async function serveView<A extends PixelViewArgs, T, R, C extends string>(ctx: PixelContext, args: A, tool: ViewTool<A, T, R, C>): Promise<PixelOutcome> {
  const refuse = (refusal: C | Shared, revision?: string): PixelOutcome => ({ ok: false, refusal, message: tool.refusals[refusal], ...(revision ? { revision } : {}) });
  const key = ctx.authorize();
  // One deadline from entry, shortened by the pairing's expiry: it covers the peer wait and the work wait.
  const invalid = new AbortController();
  const limit = Math.max(0, Math.min(PIXEL_LIMITS.deadlineMs, ctx.expiresAt() - Date.now()));
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(limit), invalid.signal]);
  let peer: PixelPeer;
  try { peer = await ctx.openPeer(signal); }
  catch (e) {
    if (ctx.signal.aborted) throw e;
    // Revoked or expired: the generic error. Still authorized: the peer failed or the deadline ran out.
    reauthorize(ctx, key);
    return refuse("render_failed");
  }
  let joined: ReturnType<typeof join>;
  let tab: LiveTabView;
  let target: T;
  try {
    reauthorize(ctx, key);
    const checked = checkTab(key, args, revisionOf(peer.doc));
    if ("refusal" in checked) return refuse(checked.refusal, checked.revision);
    tab = checked.tab;
    const found = tool.target(peer.doc, tab, args, key);
    if ("refusal" in found) return refuse(found.refusal);
    target = found.target;
    // Joined while this caller still holds its peer reference, so the flight reuses the same peer.
    joined = join(ctx, found.key, tab.revision, (read, s) => tool.work(found.target, read, s));
    if (!joined) return refuse("busy");
  } finally { peer.release(); }

  const done = new AbortController();
  const seen = watch(ctx, key, args, invalid, done.signal);
  let result: { value: R } | null = null, failure: C | Shared | null = null;
  try { result = { value: await abortable(joined.flight.result as Promise<R>, signal) }; }
  catch (e) { if (!signal.aborted) failure = tool.failure(e); }
  finally { joined.leave(); done.abort(); }
  if (ctx.signal.aborted) throw new ConnectError(409, "Request cancelled");

  // After the work: the caller's own authorization and tab, whatever the work did.
  reauthorize(ctx, key);
  if (seen.lost) return refuse(seen.lost.refusal, seen.lost.revision);
  const after = checkTab(key, args, args.revision);
  if ("refusal" in after) return refuse(after.refusal, after.revision);
  if (failure) return refuse(failure);
  if (!result) return refuse("render_failed");
  const out = tool.success(args, tab, target, result.value);
  // Immediately before the response is built.
  reauthorize(ctx, key);
  ctx.delivered();
  return { ok: true, meta: out.meta, image: out.image };
}

type Render = { frameRevision: string; image: { mimeType: "image/jpeg"; width: number; height: number; data: string } };
/** Serves one view_live_selection call. Throws (no code) when the caller is not authorized at any boundary. */
export function viewLiveSelection(ctx: PixelContext, args: PixelViewArgs): Promise<PixelOutcome> {
  return serveView<PixelViewArgs, { canvasId: string; frameId: string }, Render, PixelRefusal>(ctx, args, {
    refusals: PIXEL_REFUSALS,
    target(doc, tab, _args, key) {
      const t = resolveTarget(doc, tab);
      if ("refusal" in t) return t;
      return { key: `pixels\u0000${key.canvasId}\u0000${t.frameId}\u0000${tab.revision}`, target: { canvasId: key.canvasId, frameId: t.frameId } };
    },
    async work({ canvasId, frameId }, read, signal) {
      const snap = async () => snapshotFromDoc(read(), frameId) ?? (() => { throw new ConnectError(404, "That frame is not on the canvas any more."); })();
      const out = await review.renderReviewFrame({ canvasId, frameId, scope: personalScope(), origin: ctx.origin, signal }, snap);
      return { frameRevision: out.revision, image: out.image as Render["image"] };
    },
    failure: refusalOf,
    success(_args, tab, target, render) {
      return {
        meta: {
          tabId: args.tabId, frameId: target.frameId, selectedIds: [...tab.selectedIds],
          revision: args.revision, frameRevision: render.frameRevision, cursor: args.cursor,
          width: render.image.width, height: render.image.height,
        },
        image: { mimeType: "image/jpeg", data: render.image.data },
      };
    },
  });
}

export function pixelStateForTests() {
  const s = state();
  let callers = 0;
  for (const f of s.flights.values()) callers += f.callers;
  return { flights: s.running, callers };
}
