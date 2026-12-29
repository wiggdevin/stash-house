import type { ToolFailure } from "@stash/schema";
import { record } from "../telemetry";
import { PERSONAL_WORKSPACE_ID } from "@stash/data";
import { observerMcp, openObservePeer } from "@stash/agent/remote";
import type * as Y from "yjs";
import { FRAME_MOTION_TOOL, LIVE_TOOL, MOTION_TOOL, OBSERVER_LIMITS, PIXEL_LIMITS, PIXELS_TOOL } from "@/contracts/live-canvas";
import { authenticate, type BrokerConnection } from "./broker";
import { liveWaitOf, registeredPersonalCanvas } from "./live-owner";
import { viewLiveFrameMotion, viewLiveMotion } from "./observer-motion";
import { viewLiveSelection, type PixelContext } from "./observer-pixels";
import { liveGoal, readLive, waitLive, type LiveKey } from "./live-state";
import { loopbackCaller, setupEnabled } from "./setup-plan";
import { abortable, ConnectError, globalState, trimTimes } from "./shared";

const MINUTE = 60_000, OBSERVER_TOOLS = [LIVE_TOOL, PIXELS_TOOL, MOTION_TOOL, FRAME_MOTION_TOOL] as const;
type Peer = { doc: Y.Doc; ready: () => Promise<void>; live?: () => boolean; close: () => void };
type Shared = { refs: number; open: Promise<Peer> };
type Permits = { held: number; queue: (() => void)[] };
const state = globalState("stash.v2.canvas-observer", () => ({ pending: 0, peers: new Map<string, Shared>(), permits: new Map<string, Permits>() })).get;

export function findObserver(req: Request): BrokerConnection | null {
  if (!req.headers.get("authorization")) return null;
  try { return authenticate(req, "observer"); } catch { return null; }
}

function authorize(req: Request, c: BrokerConnection, need?: "pixels" | "motion"): LiveKey {
  if (req.signal.aborted) throw new ConnectError(409, "Request cancelled");
  if (authenticate(req, "observer") !== c) throw new ConnectError(401, "Connection is expired or revoked");
  if (c.kind !== "observer" || c.scope.type !== "canvas" || !setupEnabled() || !loopbackCaller(req)) throw new ConnectError(403, "Canvas observer is not allowed here");
  const key = { workspaceId: PERSONAL_WORKSPACE_ID, owner: c.ownerHash, canvasId: c.scope.canvasId };
  if ((need && (c.pixels !== true || !registeredPersonalCanvas(key.canvasId))) || (need === "motion" && c.motion !== true)) throw new ConnectError(403, "Canvas observer is not allowed here");
  return key;
}

function admit(c: BrokerConnection, isRead: boolean, wait: boolean, isPixels = false) {
  const o = c.observed!, now = Date.now(), cut = now - MINUTE;
  for (const list of [o.requests, o.reads, o.views]) trimTimes(list, cut);
  const full = (times: number[], max: number) => (times.length >= max ? Math.max(1, Math.ceil((times[0]! + MINUTE - now) / 1000)) : 0);
  const retry = Math.max(full(o.requests, OBSERVER_LIMITS.requestsPerMinute), isRead ? full(o.reads, OBSERVER_LIMITS.readsPerMinute) : 0, isPixels ? full(o.views, PIXEL_LIMITS.imagesPerMinute) : 0);
  if (retry) throw new ConnectError(429, "Observer rate limit reached", { "retry-after": String(retry) });
  if (wait && o.pending >= OBSERVER_LIMITS.pendingWaits) throw new ConnectError(429, "Too many pending observer waits");
  o.requests.push(now); if (isRead) o.reads.push(now); if (isPixels) o.views.push(now); c.lastSeen = now;
}

async function permit(canvasId: string, signal: AbortSignal): Promise<() => void> {
  const all = state().permits, own = all.get(canvasId) ?? (all.set(canvasId, { held: 0, queue: [] }), all.get(canvasId)!);
  if (own.held < OBSERVER_LIMITS.docReadsPerCanvas) own.held++;
  else await new Promise<void>((resolve, reject) => {
    const go = () => { signal.removeEventListener("abort", stop); resolve(); };
    const stop = () => { const i = own.queue.indexOf(go); if (i >= 0) own.queue.splice(i, 1); reject(new ConnectError(409, "Request cancelled")); };
    if (signal.aborted) return stop();
    own.queue.push(go); signal.addEventListener("abort", stop, { once: true });
  });
  let done = false;
  return () => {
    if (done) return; done = true;
    const next = own.queue.shift();
    if (next) return next();
    if (!--own.held && all.get(canvasId) === own) all.delete(canvasId);
  };
}

async function sharedPeer(canvasId: string, open: () => Promise<Peer>, signal: AbortSignal) {
  const peers = state().peers;
  let own = peers.get(canvasId);
  if (!own) {
    const made: Shared = { refs: 0, open: open() };
    made.open.catch(() => { if (peers.get(canvasId) === made) peers.delete(canvasId); });
    peers.set(canvasId, (own = made));
  }
  own.refs++;
  let dropped = false;
  const drop = () => {
    if (dropped || (dropped = true, --own.refs)) return;
    if (peers.get(canvasId) === own) peers.delete(canvasId);
    void own.open.then((p: Peer) => p.close(), () => {});
  };
  const ready: Promise<Peer> = own.open.then(async (p: Peer) => (await p.ready(), p));
  ready.catch(() => {});
  try { const p = await abortable(ready, signal); return { doc: p.doc, live: () => p.live?.() === true, release: drop }; }
  catch (e) { if (!signal.aborted && peers.get(canvasId) === own) peers.delete(canvasId); drop(); throw e; }
}

export const sharedPeerForTests = sharedPeer;

export async function observerRequest(req: Request, body: unknown, c: BrokerConnection, endpoints: () => { api: string; sync: string }): Promise<Response> {
  const b = body as { method?: unknown; params?: { name?: unknown } }, isCall = b?.method === "tools/call", toolName = b?.params?.name;
  const serve = async (): Promise<Response> => {
    const isRead = isCall && toolName === LIVE_TOOL, isPixels = c.pixels === true && isCall && toolName === PIXELS_TOOL;
    const isMotion = c.pixels === true && c.motion === true && isCall && (toolName === MOTION_TOOL || toolName === FRAME_MOTION_TOOL);
    let key = authorize(req, c, isMotion ? "motion" : isPixels ? "pixels" : undefined);
    const wait = isRead ? liveWaitOf(body) : null;
    admit(c, isRead, wait !== null, isPixels || isMotion);
    if (wait) {
      const o = c.observed!; o.pending++; state().pending++;
      try { await waitLive(key, wait.since, Math.min(wait.waitMs, c.expires - Date.now()), c.id, req.signal); }
      finally { o.pending--; state().pending--; }
      key = authorize(req, c);
    }
    const canvasId = key.canvasId;
    const peerRef = (signal: AbortSignal) => sharedPeer(canvasId, () => openObservePeer({ ...endpoints(), canvasId, agentName: "stash-observer" }), signal);
    const open = async (signal: AbortSignal) => {
      const release = await permit(canvasId, signal);
      try { const peer = await peerRef(signal); return { doc: peer.doc, live: peer.live, release: () => { peer.release(); release(); } }; }
      catch (e) { release(); throw e; }
    };
    const view = (need: "pixels" | "motion"): PixelContext => ({ authorize: () => authorize(req, c, need), signal: req.signal, tag: c.id, expiresAt: () => c.expires, openPeer: open, peerRef, origin: new URL(endpoints().api).origin, delivered: () => { c.images = { count: c.images!.count + 1, lastAt: Date.now() }; } });
    return observerMcp(req, body, {
      canvasId, open: () => open(req.signal),
      ...(c.pixels === true ? { pixels: (args) => viewLiveSelection(view("pixels"), args) } : {}),
      ...(c.pixels === true && c.motion === true ? { motion: (args) => viewLiveMotion(view("motion"), args), frameMotion: (args) => viewLiveFrameMotion(view("motion"), args) } : {}),
      read: (opts) => { const now = authorize(req, c); return { ...readLive(now, opts), task: null, goal: liveGoal(now) }; },
    });
  };
  if (!isCall) return serve();
  const start = Date.now(), name = OBSERVER_TOOLS.find((n) => n === toolName) ?? "unknown";
  let error: ToolFailure | undefined = {};
  try {
    const response = await serve();
    error = { status: response.status };
    if (response.ok) {
      const rpc = await response.clone().json().catch(() => null);
      if (rpc?.result?.isError) error = observerFailure(rpc.result.content?.[0]?.text);
      else if (rpc?.error) error = { code: rpc.error.code === -32602 ? "invalid_input" : undefined };
      if (rpc?.result && !rpc.result.isError) {
        error = undefined;
        if (name === LIVE_TOOL && c.pixels) {
          try {
            const block = rpc.result.content[0], cut = block.text.indexOf("\n") + 1, live = JSON.parse(block.text.slice(cut));
            live.notVisible = live.notVisible.filter((entry: string) => entry !== "pixels");
            block.text = block.text.slice(0, cut) + JSON.stringify(live);
            return Response.json(rpc, { headers: response.headers });
          } catch { return response; }
        }
      }
    }
    return response;
  } catch (e) {
    error = { status: (e as { status?: unknown } | null)?.status, errorClass: (e as Error | null)?.constructor?.name };
    throw e;
  } finally { record((log) => log.tool(c.id, name, Date.now() - start, error)); }
}

/** A refused view answers JSON with a `refusal` code; a refused read answers our own sentence. Neither text is kept. */
function observerFailure(text: unknown): ToolFailure {
  try { return { code: (JSON.parse(String(text)) as { refusal?: unknown }).refusal }; } catch { return { message: text }; }
}

export const observerStateForTests = () => { const s = state(); return { pending: s.pending, permits: [...s.permits.values()].reduce((n, p) => n + p.held, 0), peers: s.peers.size }; };
