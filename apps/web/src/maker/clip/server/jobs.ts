import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { activeRenderJob, createRenderJob, failRenderJob, finishRenderJob, getIdentityStore, getStore, makePath, MakeStore, recoverOutstandingRenders, setRenderProgress, type Store } from "@stash/data";
import { ClipInputError, ClipUnavailableError, renderClip, resolveFfmpeg, ToolRunError, type OverlayFont, type RenderClipDeps } from "@stash/maker/clip";
import type { Make, RenderJob, StoreScope } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";
import { findItem } from "@/library/server/catalog";
import { loadOverlayFont } from "./sources";
import { makeStore, resolveSources, timelineOf } from "./state";

interface ClipGlobals {
  running: Map<string, { makeId: string; workspaceId: string; userId: string; abort: AbortController; done: Promise<void> }>;
  swept: boolean;
  deps?: RenderClipDeps;
}
const KEY = Symbol.for("stash.clip-render");
export const clipGlobals = (): ClipGlobals => ((globalThis as typeof globalThis & { [KEY]?: ClipGlobals })[KEY] ??= { running: new Map(), swept: false });
export const renderKey = (scope: StoreScope, jobId: string) => JSON.stringify([scope.workspaceId, jobId]);
export const renderHex = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const SCRATCH = /^(\.frames-[0-9a-f]{12}|\.shot-[0-9a-f]{12}-\d{1,3}\.png|\.render-[0-9a-f]{12}\.tmp\.mp4)$/;

function removeDeadScratch(scope: StoreScope): void {
  for (const m of new MakeStore(getStore(scope)).list().map((x) => x.id)) {
    if (!/^m_[0-9a-f]{32}$/.test(m)) continue;
    for (const kind of ["clip", "motion", "animatic"]) {
      let names: string[];
      try { names = readdirSync(makePath(m, kind, scope).abs); } catch { continue; }
      for (const n of names) if (SCRATCH.test(n)) { try { rmSync(makePath(m, `${kind}/${n}`, scope).abs, { recursive: true, force: true }); } catch {} }
    }
  }
}

export function sweepStaleJobs(storeScope: StoreScope): void {
  const g = clipGlobals();
  if (g.swept || g.running.size > 0) return;
  recoverOutstandingRenders(getIdentityStore());
  g.swept = true;
  if (process.env.STASH_AUTH_MODE === "open" && !activeRenderJob(getStore(storeScope))) removeDeadScratch(storeScope);
}

export const publicError = (e: unknown): string =>
  (e instanceof Error ? e.message : "render failed").replace(/(?:file:)?\/(?:[^\s/|'"]+\/)+([^\s/|'"]+)/g, "$1").slice(0, 400) || "render failed";

export function renderFailMessage(e: unknown, isKnown: (err: unknown) => boolean): string {
  if (e instanceof ToolRunError && e.reason === "aborted") return "render cancelled";
  if (e instanceof ToolRunError && e.reason === "timeout") return "render took longer than 3 minutes and was stopped";
  return isKnown(e) ? publicError(e) : "render failed";
}

export function launchRenderJob(opts: {
  scope: StoreScope; store: Store; makeId: string; job: RenderJob; dirAbs: string; finalAbs: string; logTag: string;
  run: (ctx: { abort: AbortController; progress: (p: number) => void }) => Promise<void>;
  formatError: (e: unknown, aborted: boolean) => string;
  onCleanup?: () => void;
}): RenderJob {
  const g = clipGlobals();
  const abort = new AbortController();
  let last = 0;
  let finished = false;
  const done = (async () => {
    try {
      mkdirSync(opts.dirAbs, { recursive: true });
      setRenderProgress(opts.store, opts.job.id, 0);
      await opts.run({ abort, progress: (p) => { if (p - last >= 0.02 || p >= 1) { last = p; setRenderProgress(opts.store, opts.job.id, p); } } });
    } catch (e) {
      await rm(opts.finalAbs, { force: true }).catch(() => undefined);
      const msg = opts.formatError(e, abort.signal.aborted);
      if (msg === "render failed") console.error(`[${opts.logTag}] render failed:`, e instanceof Error ? e.name : typeof e);
      failRenderJob(opts.store, opts.job.id, msg);
    } finally {
      finished = true;
      opts.onCleanup?.();
      g.running.delete(renderKey(opts.scope, opts.job.id));
    }
  })();
  if (!finished) g.running.set(renderKey(opts.scope, opts.job.id), { makeId: opts.makeId, ...opts.scope, abort, done });
  return opts.job;
}

export function startRender(storeScope: StoreScope, make: Make): RenderJob {
  sweepStaleJobs(storeScope);
  if (!resolveFfmpeg()) throw new AgentHttpError(503, "ffmpeg is not installed at /opt/homebrew/bin/ffmpeg");
  const g = clipGlobals();
  const store = getStore(storeScope);
  if (g.running.size > 0 || activeRenderJob(store)) throw new AgentHttpError(429, "a clip is already rendering; wait for it to finish");
  const t = timelineOf(make);
  if (!t) throw new AgentHttpError(422, "this clip has no timeline yet; add a segment first");
  if (make.rev < 1) throw new AgentHttpError(422, "save the timeline before rendering");
  const { problems, files } = resolveSources(storeScope, t);
  if (problems.length) throw new AgentHttpError(422, `a source cannot be used: ${problems[0]!.reason}`, null, { problems });
  const fonts = new Map<string, OverlayFont>();
  for (const o of t.overlays) if (o.fontItemId && !fonts.has(o.fontItemId)) { const f = loadOverlayFont(o.fontItemId, (id) => findItem(id, store), store); if (f) fonts.set(o.fontItemId, f); }

  const tag = renderHex();
  const dir = makePath(make.id, "clip", storeScope);
  const tmp = makePath(make.id, `clip/.render-${tag}.tmp.mp4`, storeScope);
  const final = makePath(make.id, `clip/clip-r${make.rev}-${tag}.mp4`, storeScope);
  const job = createRenderJob(store, make.id);
  return launchRenderJob({
    scope: storeScope, store, makeId: make.id, job, dirAbs: dir.abs, finalAbs: final.abs, logTag: "clip",
    run: async ({ abort, progress }) => {
      const out = await renderClip({ timeline: t, sources: files.map((f) => ({ path: f!.file, kind: f!.source.kind })), fonts, tmpPath: tmp.abs, finalPath: final.abs, signal: abort.signal, onProgress: progress }, g.deps);
      if (abort.signal.aborted) throw new ToolRunError("render cancelled", "aborted", "");
      store.transaction(() => {
        makeStore(storeScope).addOutput(make.id, { kind: "mp4", media: { root: "store", path: final.mediaPath }, width: out.width, height: out.height, bytes: out.bytes }, { rev: make.rev });
        finishRenderJob(store, job.id);
      });
    },
    formatError: (e) => renderFailMessage(e, (x) => x instanceof ClipInputError || x instanceof ClipUnavailableError || x instanceof ToolRunError),
  });
}

export function cancelRender(makeId: string, scope?: StoreScope): boolean {
  if (process.env.STASH_AUTH_MODE === "google" && !scope) return false;
  for (const r of clipGlobals().running.values()) {
    if (r.makeId !== makeId || (scope && r.workspaceId !== scope.workspaceId)) continue;
    if (scope) { const store = getStore(scope); store.transaction(() => { if (r.userId !== scope.userId) store.assertOwner(); r.abort.abort(); }); }
    else r.abort.abort();
    return true;
  }
  return false;
}

export async function settleRenders(): Promise<void> {
  const g = clipGlobals();
  while (g.running.size) await Promise.allSettled([...g.running.values()].map((r) => r.done));
}
