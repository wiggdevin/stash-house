/**
 * Read-only canvas observer pairings on the Connect MCP route. An observer reaches get_live_canvas on its own server,
 * and view_live_selection too when it was created with pixels on (observer-pixels.ts), and view_live_motion when also
 * created with motion on (observer-motion.ts), and then view_live_frame_motion (observer-frame-motion.ts). It never
 * takes the connection FIFO or the canvas lock. Per canvas, reads share one in-flight read-only observe peer
 * (single flight) and at most OBSERVER_LIMITS.docReadsPerCanvas reads hold it at once; the rest wait in their request.
 * Authorization runs before the wait slot, after the wait and immediately before the response is built.
 */
import { record } from "../telemetry";
import { PERSONAL_WORKSPACE_ID } from "@stash/data";
import { observerMcp, openObservePeer } from "@stash/agent/remote";
import type * as Y from "yjs";
import { FRAME_MOTION_TOOL, LIVE_TOOL, MOTION_TOOL, OBSERVER_LIMITS, PIXEL_LIMITS, PIXELS_TOOL } from "@/contracts/live-canvas";
import { authenticate, ConnectError, type BrokerConnection } from "./broker";
import { liveWaitOf, registeredPersonalCanvas } from "./live-owner";
import { viewLiveFrameMotion } from "./observer-frame-motion";
import { viewLiveMotion } from "./observer-motion";
import { viewLiveSelection, type PixelContext } from "./observer-pixels";
import { liveGoal, readLive, waitLive, type LiveKey } from "./live-state";
import { loopbackCaller, setupEnabled } from "./setup-plan";

const MINUTE = 60_000;
/** `live` is absent on a peer that cannot say whether it is connected; such a peer counts as not live (fail closed). */
type Peer = { doc: Y.Doc; ready: () => Promise<void>; live?: () => boolean; close: () => void };
type Shared = { refs: number; open: Promise<Peer> };
type Permits = { held: number; queue: (() => void)[] };
type State = { pending: number; peers: Map<string, Shared>; permits: Map<string, Permits> };
const KEY = Symbol.for("stash.v2.canvas-observer");
const g = globalThis as typeof globalThis & { [KEY]?: State };
const state = () => (g[KEY] ??= { pending: 0, peers: new Map(), permits: new Map() });

/** The observer pairing that owns this bearer, or null (no bearer, another kind, unknown, expired). Never throws. */
export function findObserver(req: Request): BrokerConnection | null {
  if (!req.headers.get("authorization")) return null;
  try { return authenticate(req, "observer"); } catch { return null; }
}

/** The pairing still exists, is still an observer on one canvas, and the request is still a loopback personal one. */
function authorize(req: Request, c: BrokerConnection): LiveKey {
  if (req.signal.aborted) throw new ConnectError(409, "Request cancelled");
  if (authenticate(req, "observer") !== c) throw new ConnectError(401, "Connection is expired or revoked");
  if (c.kind !== "observer" || c.scope.type !== "canvas" || !setupEnabled() || !loopbackCaller(req)) throw new ConnectError(403, "Canvas observer is not allowed here");
  return { workspaceId: PERSONAL_WORKSPACE_ID, owner: c.ownerHash, canvasId: c.scope.canvasId };
}

/** A pixels call also needs the pixels flag and a canvas still registered for the personal owner. */
function authorizePixels(req: Request, c: BrokerConnection): LiveKey {
  const key = authorize(req, c);
  if (c.pixels !== true || !registeredPersonalCanvas(key.canvasId)) throw new ConnectError(403, "Canvas observer is not allowed here");
  return key;
}

/** A motion call also needs the motion flag, besides everything a pixels call needs. */
function authorizeMotion(req: Request, c: BrokerConnection): LiveKey {
  const key = authorizePixels(req, c);
  if (c.motion !== true) throw new ConnectError(403, "Canvas observer is not allowed here");
  return key;
}

/**
 * Rolling-minute limits, all computed before anything is recorded. A refused request is not recorded and does not move
 * lastSeen. A pixels or motion call counts toward requests and the shared image window, not toward reads.
 */
function admit(c: BrokerConnection, isRead: boolean, wait: boolean, isPixels = false) {
  const o = c.observed!, now = Date.now(), cut = now - MINUTE;
  o.requests = o.requests.filter((t) => t > cut);
  o.reads = o.reads.filter((t) => t > cut);
  o.views = o.views.filter((t) => t > cut);
  const full = (times: number[], max: number) => (times.length >= max ? Math.max(1, Math.ceil((times[0]! + MINUTE - now) / 1000)) : 0);
  const retry = Math.max(full(o.requests, OBSERVER_LIMITS.requestsPerMinute), isRead ? full(o.reads, OBSERVER_LIMITS.readsPerMinute) : 0,
    isPixels ? full(o.views, PIXEL_LIMITS.imagesPerMinute) : 0);
  if (retry) throw new ConnectError(429, "Observer rate limit reached", { "retry-after": String(retry) });
  if (wait && o.pending >= OBSERVER_LIMITS.pendingWaits) throw new ConnectError(429, "Too many pending observer waits");
  o.requests.push(now);
  if (isRead) o.reads.push(now);
  if (isPixels) o.views.push(now);
  c.lastSeen = now;
}

/** One of the canvas's document-read permits; waits (abortably) in arrival order. The release hands it on. */
async function permit(canvasId: string, signal: AbortSignal): Promise<() => void> {
  const all = state().permits;
  let p = all.get(canvasId);
  if (!p) all.set(canvasId, (p = { held: 0, queue: [] }));
  const own = p;
  if (own.held < OBSERVER_LIMITS.docReadsPerCanvas) own.held++;
  else await new Promise<void>((resolve, reject) => {
    const go = () => { signal.removeEventListener("abort", stop); resolve(); };
    const stop = () => { const i = own.queue.indexOf(go); if (i >= 0) own.queue.splice(i, 1); reject(new ConnectError(409, "Request cancelled")); };
    if (signal.aborted) return stop();
    own.queue.push(go);
    signal.addEventListener("abort", stop, { once: true });
  });
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const next = own.queue.shift();
    if (next) return next();
    own.held--;
    if (!own.held && all.get(canvasId) === own) all.delete(canvasId);
  };
}

/** Rejects when `signal` aborts, without cancelling `work` (other holders may still use it). */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new ConnectError(409, "Request cancelled"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * The canvas's shared observe peer: opened once for concurrent reads, closed when the last one releases it. An aborted
 * request gives up its reference at once; the open goes on for other holders and, with none left, closes when it settles.
 */
async function sharedPeer(canvasId: string, open: () => Promise<Peer>, signal: AbortSignal): Promise<{ doc: Y.Doc; live: () => boolean; release: () => void }> {
  const peers = state().peers;
  let s = peers.get(canvasId);
  if (!s) {
    const made: Shared = { refs: 0, open: open() };
    // A failed open is never reused.
    made.open.catch(() => { if (peers.get(canvasId) === made) peers.delete(canvasId); });
    peers.set(canvasId, (s = made));
  }
  const own = s;
  own.refs++;
  let dropped = false;
  const drop = () => {
    if (dropped) return;
    dropped = true;
    if (--own.refs) return;
    if (peers.get(canvasId) === own) peers.delete(canvasId);
    void own.open.then((p: Peer) => p.close(), () => {});
  };
  const ready: Promise<Peer> = own.open.then(async (p: Peer) => { await p.ready(); return p; });
  ready.catch(() => {});
  try { const p = await abortable(ready, signal); return { doc: p.doc, live: () => p.live?.() === true, release: drop }; }
  catch (e) {
    // A peer that failed or lost its connection is not handed to later reads; current holders still release it.
    if (!signal.aborted && peers.get(canvasId) === own) peers.delete(canvasId);
    drop(); throw e;
  }
}

/** Test access to the shared peer map logic. */
export const sharedPeerForTests = sharedPeer;

/** Serves one MCP request for an observer pairing. `endpoints` gives the loopback API and sync URLs. */
export async function observerRequest(req: Request, body: unknown, c: BrokerConnection, endpoints: () => { api: string; sync: string }): Promise<Response> {
  const b = body as { method?: unknown; params?: { name?: unknown } };
  if (b?.method !== "tools/call") return serveObserver(req,body,c,endpoints);
  const start = Date.now();
  const name = [LIVE_TOOL, PIXELS_TOOL, MOTION_TOOL, FRAME_MOTION_TOOL].find(n=>n===b.params?.name) ?? "unknown";
  let error: string|undefined = "failed";
  try {
    const response = await serveObserver(req,body,c,endpoints);
    if(response.ok) {
      const rpc = await response.clone().json().catch(()=>null);
      if(rpc?.result && !rpc.result.isError) {
        error = undefined;
        // The shared live read describes metadata only. This grant adds a separate pixel tool.
        if (name === LIVE_TOOL && c.pixels) {
          try {
            const block = rpc.result.content[0];
            const start = block.text.indexOf("\n") + 1;
            const live = JSON.parse(block.text.slice(start));
            live.notVisible = live.notVisible.filter((entry: string) => entry !== "pixels");
            block.text = block.text.slice(0, start) + JSON.stringify(live);
            return Response.json(rpc, { headers: response.headers });
          } catch {
            // A read whose text no longer has this shape is still a good read: send it unchanged.
            return response;
          }
        }
      }
    }
    return response;
  } finally {
    record(log=>log.tool(c.id,name,Date.now()-start,error));
  }
}

async function serveObserver(req: Request, body: unknown, c: BrokerConnection, endpoints: () => { api: string; sync: string }): Promise<Response> {
  const b = body as { method?: unknown; params?: { name?: unknown } };
  const isRead = b?.method === "tools/call" && b.params?.name === LIVE_TOOL;
  // A call of a tool the pairing was not granted is an ordinary request: the server has no such tool and says so.
  const isPixels = c.pixels === true && b?.method === "tools/call" && b.params?.name === PIXELS_TOOL;
  const isMotion = c.pixels === true && c.motion === true && b?.method === "tools/call" && (b.params?.name === MOTION_TOOL || b.params?.name === FRAME_MOTION_TOOL);
  let key = isMotion ? authorizeMotion(req, c) : isPixels ? authorizePixels(req, c) : authorize(req, c);
  const wait = isRead ? liveWaitOf(body) : null;
  // Pictures and both motion tools share one image window.
  admit(c, isRead, wait !== null, isPixels || isMotion);
  if (wait) {
    const o = c.observed!;
    o.pending++; state().pending++;
    try { await waitLive(key, wait.since, Math.min(wait.waitMs, c.expires - Date.now()), c.id, req.signal); }
    finally { o.pending--; state().pending--; }
    key = authorize(req, c);
  }
  const canvasId = key.canvasId;
  const peerRef = (signal: AbortSignal) => sharedPeer(canvasId, () => openObservePeer({ ...endpoints(), canvasId, agentName: "stash-observer" }), signal);
  const open = async (signal: AbortSignal) => {
    const release = await permit(canvasId, signal);
    try {
      const peer = await peerRef(signal);
      return { doc: peer.doc, live: peer.live, release: () => { peer.release(); release(); } };
    } catch (e) { release(); throw e; }
  };
  const view = (authorizeView: () => LiveKey): PixelContext => ({
    authorize: authorizeView,
    signal: req.signal,
    tag: c.id,
    expiresAt: () => c.expires,
    openPeer: open,
    peerRef,
    origin: new URL(endpoints().api).origin,
    delivered: () => { c.images = { count: c.images!.count + 1, lastAt: Date.now() }; },
  });
  return observerMcp(req, body, {
    canvasId,
    open: () => open(req.signal),
    ...(c.pixels === true ? { pixels: (args) => viewLiveSelection(view(() => authorizePixels(req, c)), args) } : {}),
    ...(c.pixels === true && c.motion === true ? {
      motion: (args) => viewLiveMotion(view(() => authorizeMotion(req, c)), args),
      frameMotion: (args) => viewLiveFrameMotion(view(() => authorizeMotion(req, c)), args),
    } : {}),
    // Immediately before the response is built: revocation, expiry or abort during the load gives no payload.
    read: (opts) => {
      const now = authorize(req, c);
      return { ...readLive(now, opts), task: null, goal: liveGoal(now) };
    },
  });
}

export function observerStateForTests() {
  const s = state();
  let permits = 0;
  for (const p of s.permits.values()) permits += p.held;
  return { pending: s.pending, permits, peers: s.peers.size };
}
