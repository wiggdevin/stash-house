import { agentEditRefusal, findFreeCentre, getFrame, makeFrames, obstacles, PLACEMENT_GAP, type OpOrigin } from "@stash/doc";
import { isRenderActive, MAKER_RUN_CAPS, mediaUrl, type MediaRef, type RenderStateResponse } from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "../errors";
import { isOwnerAutonomous } from "../room";
import type { ToolContext } from "../tools";
import { writeMark } from "../write-marks";

export const MAX_VIEW_CALLS = 8;
export const allowNonGrow = { allowOverCap: ({ beforeBytes, afterBytes }: { beforeBytes: number; afterBytes: number }) => afterBytes <= beforeBytes };
const isMediaRef = (v: unknown): v is MediaRef =>
  !!v && typeof v === "object" && ["library", "store", "remote"].includes((v as MediaRef).root) && (typeof (v as { path?: unknown }).path === "string" || typeof (v as { url?: unknown }).url === "string");
export function mediaOut(value: unknown, depth = 0): unknown {
  if (depth > 12) return null;
  if (isMediaRef(value)) return value.root === "remote" ? null : mediaUrl(value);
  if (Array.isArray(value)) return value.map((v) => mediaOut(v, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "docPath" && k !== "packetPath").map(([k, v]) => [k, mediaOut(v, depth + 1)]));
  return value;
}
export const origin = (ctx: ToolContext): OpOrigin => `agent:${ctx.config.agentName}`;
export const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
export const post = (body: unknown): RequestInit => jsonInit("POST", body);
export const flushOk = (ctx: ToolContext, written?: Doc): Promise<boolean> => Promise.resolve(ctx.flush?.(written)).then(() => true, () => false);
/** `out` once the sync server confirms `written`, the copy of the canvas the call wrote to (ToolContext.flush). */
export const flushed = async <T>(ctx: ToolContext, out: T, written?: Doc): Promise<T> => (await ctx.flush?.(written), out);
export function needCanvas(ctx: ToolContext, msg = "this tool works only in a canvas conversation"): { doc: Doc; canvasId: string } {
  if (ctx.config.scope.type !== "canvas" || !ctx.canvas) throw new ToolError(msg);
  return { doc: ctx.canvas, canvasId: ctx.config.scope.canvasId };
}
/**
 * The canvas copy current now, holding everything the sync server holds (latest; where there is no sync server, made
 * ready): a copy the peer stopped on is reloaded, so a write here can go out, and what others stored is on it even when
 * the server's broadcast of it has not arrived yet, so a check made here sees a person's change made while a call waited.
 */
export async function currentCanvas(ctx: ToolContext): Promise<Doc> {
  needCanvas(ctx);
  await (ctx.latest ?? ctx.ready)?.();
  return needCanvas(ctx).doc;
}
/** What a frame must link after a wait: one make id, none (null), or any of a list. */
export type Links = Readonly<Record<string, string | null | readonly (string | null)[]>>;
/** A frame the call works on links another make than the call expects: someone changed it while the call waited. */
export class LinkChanged extends ToolError {
  constructor(readonly frameId: string, readonly linked: string | null) {
    super(`frame ${frameId} links ${linked ? `make ${linked}` : "no make"} now: it changed while this call waited, so this call stopped and left the frame as it is`);
  }
}
/** Throws LinkChanged when a frame of `links` that is on `doc` links another make than the call expects. */
export function checkLinks(doc: Doc, links: Links): void {
  for (const [id, want] of Object.entries(links)) {
    const f = getFrame(doc, id);
    if (!f) continue; // a frame that is gone is the caller's to report
    const linked = f.makeId ?? null, ok = Array.isArray(want) ? want.includes(linked) : linked === want;
    if (!ok) throw new LinkChanged(id, linked);
  }
}
/** Whether frame `id` on `doc` now links a make other than `own` (the call's, or none): a cleanup leaves such a frame. */
export const linksOther = (doc: Doc, id: string, own: string | null): boolean => { const m = getFrame(doc, id)?.makeId; return !!m && m !== own; };
/**
 * The canvas copy a call writes to after it waited (on the web API, say), checked there just before the writes that
 * depend on what it found before it waited. Another call's refused write can make the peer reload its copy meanwhile,
 * and a write to the dropped copy never reaches the canvas (peer.ts), so the call takes the current copy, holding what
 * the sync server holds (currentCanvas), and goes on there. Before it moves to another copy, what it wrote to the
 * dropped one must be on the sync server (its flush of that copy confirms this from the reloaded one, or rejects):
 * otherwise the call would go on as if an earlier write of its, such as a frame's make link, had landed. The current
 * copy must hold `frameIds`, the frames the call made or works on from before it waited: a person may have deleted one
 * meanwhile. Each frame of `links` must still link the make the call expects (LinkChanged): a person or another call
 * may have linked it to another make while this one waited.
 */
export async function retake(ctx: ToolContext, doc: Doc, frameIds: readonly string[], links: Links = {}): Promise<Doc> {
  let now = await currentCanvas(ctx);
  if (now !== doc && writeMark(doc)) {
    await ctx.flush?.(doc);
    now = await currentCanvas(ctx);
  }
  const missing = frameIds.filter((id) => !getFrame(now, id));
  if (missing.length) {
    throw new ToolError(now !== doc
      ? `the canvas was reloaded while this call waited (a change was refused), and frame ${missing.join(", ")} is not on it`
      : `frame ${missing.join(", ")} is not on the canvas: it was removed while this call waited, so this call stopped`);
  }
  checkLinks(now, links);
  return now;
}
/**
 * What a failed maker call's cleanup adds when it keeps make `makeId`, or null when the make can go: no frame on `doc`
 * links it and the sync server confirmed the cleanup (`synced`). A frame the cleanup could not take back (a person locked
 * it, say) keeps the make; so does a cleanup the server did not confirm, after which a frame may still link it.
 */
export function makeKept(doc: Doc, makeId: string, synced: boolean): string | null {
  const linked = makeFrames(doc, makeId).map((f) => f.id);
  if (linked.length) return `make ${makeId} was kept: ${linked.length > 1 ? `frames ${linked.join(", ")} still link it` : `frame ${linked[0]} still links it`}`;
  return synced ? null : `make ${makeId} was kept: the sync server did not confirm the cleanup, so a frame may still link it`;
}
/** What a failed maker call's cleanup adds for make `makeId` that it did not make (it was there before), never deleted. */
export const notMade = (makeId: string): string => `make ${makeId} was kept: it was there before this call`;
/** The error a failed maker call throws when its cleanup kept something: the call's own failure, then what was kept. */
export function cleanupLeft(e: unknown, fallback: string, kept: string): ToolError {
  const msg = e instanceof ToolError ? e.message : fallback;
  return new ToolError(`${/[.!?]$/.test(msg) ? msg : `${msg}.`} Cleanup was not complete: ${kept}.`, { cause: e });
}
export function editRefusal(ctx: ToolContext, doc: Doc, id: string, grants?: { grantFrameIds?: readonly string[] }): string | null {
  return agentEditRefusal(doc, id, origin(ctx), ctx.config.context.selectedNodeIds, {
    ...(grants ?? {}),
    ownerAutonomy: isOwnerAutonomous(ctx),
  });
}
export function assertEditableIds(ctx: ToolContext, doc: Doc, ids: readonly string[], suffix: string, grants?: { grantFrameIds?: readonly string[] }): void {
  const problems = [...new Set(ids)].flatMap((id) => { const why = editRefusal(ctx, doc, id, grants); return why ? [why] : []; });
  if (problems.length) throw new ToolError(`${problems.slice(0, 5).join("; ")}. ${suffix}`);
}
export function takeMakerBudget(ctx: ToolContext, key: keyof typeof MAKER_RUN_CAPS, n = 1): void {
  const used = (ctx.budget.maker ??= {}), next = (used[key] ?? 0) + n;
  if (next > MAKER_RUN_CAPS[key]) throw new ToolError(`this run has used its ${key} limit (${MAKER_RUN_CAPS[key]})`);
  used[key] = next;
}
export function refundMakerBudget(ctx: ToolContext, key: keyof typeof MAKER_RUN_CAPS, n = 1): void {
  const used = ctx.budget.maker;
  if (used?.[key]) used[key] = Math.max(0, used[key]! - n);
}
export async function apiFetch(ctx: ToolContext, path: string, init?: RequestInit): Promise<Response> {
  try { return await ctx.api(path, init); } catch { throw new ToolError("the Stash House web API is not reachable"); }
}
async function answer<T>(ctx: ToolContext, path: string, init?: RequestInit, on501?: (msg: string) => string): Promise<{ body: T; status: number }> {
  const res = await apiFetch(ctx, path, init), body: any = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = typeof body?.error === "string" ? body.error.slice(0, 2000) : `HTTP ${res.status}`;
    throw new ToolError(res.status === 501 ? (on501 ? on501(msg) : `${msg} (this part of Stash is not available yet)`) : msg);
  }
  return { body: body as T, status: res.status };
}
export async function call<T = any>(ctx: ToolContext, path: string, init?: RequestInit, on501?: (msg: string) => string): Promise<T> {
  return (await answer<T>(ctx, path, init, on501)).body;
}
/**
 * A request that makes a record or finds the one already there (POST /makes answers 201 for a new make, 200 for the
 * make the frame already had): its body, and whether this request made it. A failed call takes back only what it made.
 */
export async function callMade<T = any>(ctx: ToolContext, path: string, init?: RequestInit): Promise<{ body: T; made: boolean }> {
  const { body, status } = await answer<T>(ctx, path, init);
  return { body, made: status === 201 };
}
export function freeSpotRight(doc: Doc, width: number, height: number, gap = PLACEMENT_GAP, rowGap = 160): { x: number; y: number } {
  const obs = obstacles(doc);
  const near = obs.length ? { x: Math.max(...obs.map((b) => b.left + b.width)) + rowGap + width / 2, y: Math.min(...obs.map((b) => b.top)) + height / 2 } : { x: 0, y: 0 };
  return findFreeCentre(doc, { near, width, height, gap });
}
export async function pollRender<T extends RenderStateResponse>(
  ctx: ToolContext, leftRunning: WeakMap<object, Map<string, string>>, wait: { pollMs: number; maxMs: number },
  opts: {
    resolve: (capped: unknown) => Promise<{ makeId: string; path: string; current: T }>;
    on501?: (msg: string) => string; requireJobId?: boolean; throwOnSuperseded?: boolean;
    checkOutput?: (state: T, jobId: string) => void; nextHint: string; preCap?: (capped: unknown) => void;
  },
) {
  let capped: unknown = null;
  try { takeMakerBudget(ctx, "renders"); } catch (e) { capped = e; }
  if (capped) opts.preCap?.(capped);
  let taken = !capped;
  const refund = () => { if (taken) refundMakerBudget(ctx, "renders"); taken = false; };
  const map = leftRunning.get(ctx.budget) ?? leftRunning.set(ctx.budget, new Map()).get(ctx.budget)!;
  let makeId: string, path: string, started: T;
  try {
    const res = await opts.resolve(capped);
    makeId = res.makeId; path = res.path;
    if (isRenderActive(res.current.job) || (res.current.job && res.current.job.id === map.get(makeId))) { refund(); started = res.current; }
    else { if (capped) throw capped; started = await call<T>(ctx, path, post({}), opts.on501); }
  } catch (e) { refund(); throw e; }
  const jobId = started.job?.id;
  if (opts.requireJobId && !jobId) throw new ToolError("the render job is unavailable");
  let state = started;
  const deadline = Date.now() + wait.maxMs;
  while (isRenderActive(state.job) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, wait.pollMs));
    state = await call<T>(ctx, path, undefined, opts.on501);
    if (state.job?.id !== jobId) { if (opts.throwOnSuperseded) throw new ToolError("the render was superseded; no MP4 returned"); break; }
  }
  const job = state.job && { id: state.job.id, status: state.job.status, progress: Math.round(state.job.progress * 100) / 100, error: state.job.error };
  if (job && isRenderActive(job)) map.set(makeId, job.id); else map.delete(makeId);
  if (job?.status === "failed") throw new ToolError(`the render failed: ${job.error ?? "unknown error"}`);
  if (job?.status === "done" && jobId) opts.checkOutput?.(state, jobId);
  const output = job?.status === "done" && state.output ? { url: state.output.url, width: state.output.width, height: state.output.height, bytes: state.output.bytes } : null;
  return { makeId, job, output, ...(isRenderActive(job) ? { next: opts.nextHint } : {}) };
}
