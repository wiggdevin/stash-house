/** Observer view lifecycle, single-flight capture slot, and view_live_selection. */
import type * as Y from "yjs";
import { encodeSnapshot, snapshot } from "yjs";
import { get } from "@stash/doc";
import type { PixelOutcome, PixelViewArgs } from "@stash/agent/remote";
import { LIVE_STALE_MS, PIXEL_LIMITS, PIXEL_REFUSALS, type PixelRefusal } from "@/contracts/live-canvas";
import { snapshotFromDoc, type FrameSnapshot } from "@/library/server/export/frame-source";
import * as review from "./review-frame";
import { readLive, waitLive, type LiveKey, type LiveTabView } from "./live-state";
import { personalScope } from "./setup-plan";
import { abortable, ConnectError, sha256 } from "./shared";

type PixelPeer = { doc: Y.Doc; live: () => boolean; release: () => void };
export interface PixelContext {
  authorize(): LiveKey;
  signal: AbortSignal;
  tag: string;
  expiresAt(): number;
  openPeer(signal: AbortSignal): Promise<PixelPeer>;
  peerRef(signal: AbortSignal): Promise<PixelPeer>;
  origin: string;
  delivered(): void;
}

type Flight = { key: string; callers: number; ctrl: AbortController; settled: boolean; result: Promise<unknown> };
type State = { flights: Map<string, Flight>; running: number };
const KEY = Symbol.for("stash.v2.observer-pixels");
const g = globalThis as typeof globalThis & { [KEY]?: State };
const state = () => (g[KEY] ??= { flights: new Map(), running: 0 });

type Shared = "no_selection" | "stale_revision" | "stale_selection" | "tab_not_live" | "busy" | "render_failed";
interface ViewTool<A extends PixelViewArgs, T, R, C extends string> {
  refusals: Record<C | Shared, string>;
  target(doc: Y.Doc, tab: LiveTabView, args: A, key: LiveKey): { key: string; target: T } | { refusal: C | Shared };
  work(target: T, read: () => Y.Doc, signal: AbortSignal): Promise<R>;
  failure(e: unknown): C | Shared;
  success(args: A, tab: LiveTabView, target: T, result: R): { meta: Record<string, unknown>; image: { mimeType: "image/jpeg"; data: string } };
}

const revisionOf = (doc: Y.Doc) => sha256(encodeSnapshot(snapshot(doc)));

function reauthorize(ctx: PixelContext, key: LiveKey): void {
  const now = ctx.authorize();
  if (now.workspaceId !== key.workspaceId || now.owner !== key.owner || now.canvasId !== key.canvasId) throw new ConnectError(403, "Canvas observer is not allowed here");
}

type TabCheck = { tab: LiveTabView } | { refusal: Shared; revision?: string };
function checkTab(key: LiveKey, args: PixelViewArgs, election: string): TabCheck {
  const r = readLive(key, { tabId: args.tabId, revision: election }), t = r.tabs[0];
  if (!t || !t.fresh || t.focused !== true || t.visible !== true) return { refusal: "tab_not_live" };
  if (t.revision !== args.revision) return { refusal: "stale_revision", revision: t.revision };
  if (t.revision !== election) return { refusal: "stale_revision" };
  if (r.activeTabId !== args.tabId) return { refusal: "tab_not_live" };
  if (t.cursor !== args.cursor) return { refusal: "stale_selection" };
  return { tab: t };
}

export function selectFrameTarget(doc: Y.Doc, { selectedIds: ids, overflow }: LiveTabView, shown: (s: FrameSnapshot) => FrameSnapshot): FrameSnapshot | { refusal: "no_selection" | "not_one_frame" } {
  if (overflow > 0) return { refusal: "not_one_frame" };
  if (!ids.length) return { refusal: "no_selection" };
  const first = get<{ id: string; type?: string; parentId?: string }>(doc, "artboards", ids[0]!);
  const frameId = first?.type === "frame" ? first.id : first?.parentId;
  const raw = frameId ? snapshotFromDoc(doc, frameId) : null;
  if (!raw) return { refusal: "not_one_frame" };
  const snap = shown(raw);
  try { review.assertDrawable(snap); } catch { return { refusal: "not_one_frame" }; }
  if (ids.length === 1 && ids[0] === frameId) return snap;
  const drawn = new Set(snap.children.map((n) => n.id));
  return ids.every((id) => drawn.has(id)) ? snap : { refusal: "not_one_frame" };
}

export function frameRefusalOf(e: unknown): PixelRefusal {
  if (e instanceof review.NotClearedError) return "not_cleared";
  if (e instanceof ConnectError) {
    if (e.status === 413) return "too_large";
    if (e.status === 409) return "stale_revision";
    if (e.status === 429) return "busy";
    if (e.status === 404) return "not_one_frame";
  }
  return "render_failed";
}

export const readFrameSnap = (read: () => Y.Doc, frameId: string) => async () => {
  const now = snapshotFromDoc(read(), frameId);
  if (!now) throw new ConnectError(404, "That frame is not on the canvas any more.");
  return now;
};

function startFlight<R>(key: string, ctx: PixelContext, revision: string, work: (read: () => Y.Doc, signal: AbortSignal) => Promise<R>): Flight {
  const s = state(), ctrl = new AbortController();
  const flight: Flight = { key, callers: 0, ctrl, settled: false, result: null as unknown as Promise<R> };
  s.running++;
  flight.result = (async () => {
    const peer = await ctx.peerRef(ctrl.signal);
    try {
      const read = () => {
        if (!peer.live()) throw new ConnectError(503, "The canvas could not be read right now; try again.");
        if (revisionOf(peer.doc) !== revision) throw new ConnectError(409, "The canvas changed.");
        return peer.doc;
      };
      const out = await work(read, ctrl.signal);
      if (!peer.live()) throw new ConnectError(503, "The canvas connection was lost.");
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

function join<R>(ctx: PixelContext, key: string, revision: string, work: (read: () => Y.Doc, signal: AbortSignal) => Promise<R>) {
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
      if (left) return; left = true;
      if (--own.callers) return;
      if (s.flights.get(key) === own) s.flights.delete(key);
      if (!own.settled) own.ctrl.abort();
    },
  };
}

function watch(ctx: PixelContext, key: LiveKey, args: PixelViewArgs, invalid: AbortController, done: AbortSignal) {
  const seen: { lost: Exclude<TabCheck, { tab: LiveTabView }> | null } = { lost: null };
  void (async () => {
    while (!done.aborted && !invalid.signal.aborted) {
      const since = readLive(key, {}).cursor, now = checkTab(key, args, args.revision);
      if ("refusal" in now) { seen.lost = now; return invalid.abort(); }
      const ms = Math.min(LIVE_STALE_MS - now.tab.ageMs, ctx.expiresAt() - Date.now(), PIXEL_LIMITS.deadlineMs);
      await waitLive(key, since, Math.max(1, ms), ctx.tag, done);
      if (done.aborted) return;
      try { reauthorize(ctx, key); } catch { return invalid.abort(); }
    }
  })();
  return seen;
}

export async function serveView<A extends PixelViewArgs, T, R, C extends string>(ctx: PixelContext, args: A, tool: ViewTool<A, T, R, C>): Promise<PixelOutcome> {
  const refuse = (refusal: C | Shared, revision?: string): PixelOutcome => ({ ok: false, refusal, message: tool.refusals[refusal], ...(revision ? { revision } : {}) });
  const key = ctx.authorize(), invalid = new AbortController();
  const left = ctx.expiresAt() - Date.now();
  const limit = left < PIXEL_LIMITS.deadlineMs ? Math.max(0, left + 10) : PIXEL_LIMITS.deadlineMs;
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(limit), invalid.signal]);
  let peer: PixelPeer;
  try { peer = await ctx.openPeer(signal); } catch (e) {
    if (ctx.signal.aborted) throw e;
    reauthorize(ctx, key);
    return refuse("render_failed");
  }
  let joined: ReturnType<typeof join>, tab: LiveTabView, target: T;
  try {
    reauthorize(ctx, key);
    const checked = checkTab(key, args, revisionOf(peer.doc));
    if ("refusal" in checked) return refuse(checked.refusal, checked.revision);
    tab = checked.tab;
    const found = tool.target(peer.doc, tab, args, key);
    if ("refusal" in found) return refuse(found.refusal);
    target = found.target;
    joined = join(ctx, found.key, tab.revision, (read, s) => tool.work(found.target, read, s));
    if (!joined) return refuse("busy");
  } finally { peer.release(); }

  const done = new AbortController(), seen = watch(ctx, key, args, invalid, done.signal);
  let result: { value: R } | null = null, failure: C | Shared | null = null;
  try { result = { value: await abortable(joined.flight.result as Promise<R>, signal) }; }
  catch (e) { if (!signal.aborted) failure = tool.failure(e); }
  finally { joined.leave(); done.abort(); }
  if (ctx.signal.aborted) throw new ConnectError(409, "Request cancelled");

  reauthorize(ctx, key);
  if (seen.lost) return refuse(seen.lost.refusal, seen.lost.revision);
  const after = checkTab(key, args, args.revision);
  if ("refusal" in after) return refuse(after.refusal, after.revision);
  if (failure) return refuse(failure);
  if (!result) return refuse("render_failed");
  const out = tool.success(args, tab, target, result.value);
  reauthorize(ctx, key);
  ctx.delivered();
  return { ok: true, meta: out.meta, image: out.image };
}

type Render = { frameRevision: string; image: { mimeType: "image/jpeg"; width: number; height: number; data: string } };
export function viewLiveSelection(ctx: PixelContext, args: PixelViewArgs): Promise<PixelOutcome> {
  return serveView<PixelViewArgs, { canvasId: string; frameId: string }, Render, PixelRefusal>(ctx, args, {
    refusals: PIXEL_REFUSALS,
    target(doc, tab, _args, key) {
      const snap = selectFrameTarget(doc, tab, review.visibleSnapshot);
      if ("refusal" in snap) return snap;
      return { key: `pixels\u0000${key.canvasId}\u0000${snap.frame.id}\u0000${tab.revision}`, target: { canvasId: key.canvasId, frameId: snap.frame.id } };
    },
    async work({ canvasId, frameId }, read, signal) {
      const out = await review.renderReviewFrame({ canvasId, frameId, scope: personalScope(), origin: ctx.origin, signal }, readFrameSnap(read, frameId));
      return { frameRevision: out.revision, image: out.image as Render["image"] };
    },
    failure: frameRefusalOf,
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
  return { flights: s.running, callers: [...s.flights.values()].reduce((n, f) => n + f.callers, 0) };
}
