import { findItem } from "@/library/server/catalog";
import type { StoreScope } from "@stash/schema";
/**
 * Clip render jobs in this process (Maker-E). One render at a time on this machine (CLIP_LIMITS.concurrency): the
 * running flag and abort controllers live on globalThis, because Next may load a route module more than once. Jobs
 * a dead process left queued or running are failed once, the first time a render route runs.
 */
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import {
  activeRenderJob,
  createRenderJob,
  failRenderJob,
  getIdentityStore,
  recoverOutstandingRenders,
  finishRenderJob,
  getStore,
  makePath,
  MakeStore,
  setRenderProgress,
} from "@stash/data";
import type { Make, RenderJob } from "@stash/schema";
import { ClipInputError, ClipUnavailableError, renderClip, resolveFfmpeg, ToolRunError, type OverlayFont, type RenderClipDeps } from "@stash/maker/clip";
import { AgentHttpError } from "@/agent-server/errors";
import { loadOverlayFont } from "./sources";
import { makeStore, resolveSources, timelineOf } from "./state";

interface ClipGlobals {
  running: Map<string, { makeId: string; workspaceId: string; userId: string; abort: AbortController; done: Promise<void> }>;
  swept: boolean;
  /** Tests swap the engine's deps (fake overlay launch). */
  deps?: RenderClipDeps;
}
const KEY = Symbol.for("stash.clip-render");
type G = typeof globalThis & { [KEY]?: ClipGlobals };
export function clipGlobals(): ClipGlobals {
  const g = globalThis as G;
  return (g[KEY] ??= { running: new Map(), swept: false });
}

/** Scratch a render leaves until it ends, by name: motion frame folders, animatic shot stills and temp MP4s. */
const SCRATCH = /^(\.frames-[0-9a-f]{12}|\.shot-[0-9a-f]{12}-\d{1,3}\.png|\.render-[0-9a-f]{12}\.tmp\.mp4)$/;

/**
 * Remove the scratch of renders that are no longer running (3z W6). Only called when no job row is queued or running
 * and this process runs no render, so every scratch file is a dead render's. Only names that match SCRATCH, only
 * inside `<makes home>/<make>/{clip,motion,animatic}/`; a link is removed as a link, never followed.
 */
function removeDeadScratch(scope:StoreScope): void {
  const makes = new MakeStore(getStore(scope)).list().map(m=>m.id);
  for (const m of makes) {
    if (!/^m_[0-9a-f]{32}$/.test(m)) continue;
    for (const kind of ["clip", "motion", "animatic"]) {
      let names: string[];
      try {
        names = readdirSync(makePath(m,kind,scope).abs);
      } catch {
        continue;
      }
      for (const n of names) if (SCRATCH.test(n)) {
        try {rmSync(makePath(m,kind+"/"+n,scope).abs,{recursive:true,force:true});} catch { /* refuse unknown or linked scratch */ }
      }
    }
  }
}

/** Fail jobs left by an earlier process (none of them can still be running) and remove their scratch. Once per process. */
export function sweepStaleJobs(storeScope: StoreScope): void {
  const g = clipGlobals();
  if (g.swept) return;
  if (g.running.size > 0) return;
  recoverOutstandingRenders(getIdentityStore());
  g.swept = true;
  if (process.env.STASH_AUTH_MODE === "open" && !activeRenderJob(getStore(storeScope))) removeDeadScratch(storeScope);
}

/** Paths never reach the UI: replace any absolute path in an error with its file name. */
export function publicError(e: unknown): string {
  const msg = e instanceof Error ? e.message : "render failed";
  return msg.replace(/(?:file:)?\/(?:[^\s/|'"]+\/)+([^\s/|'"]+)/g, "$1").slice(0, 400) || "render failed";
}

const hex = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/** Start a render of the make's saved timeline. Answers the queued job; the work continues in the background. */
export function startRender(storeScope: StoreScope, make: Make): RenderJob {
  sweepStaleJobs(storeScope);
  if (!resolveFfmpeg()) throw new AgentHttpError(503, "ffmpeg is not installed at /opt/homebrew/bin/ffmpeg");
  const g = clipGlobals();
  const store = getStore(storeScope);
  if (g.running.size > 0 || activeRenderJob(store)) throw new AgentHttpError(429, "a clip is already rendering; wait for it to finish");
  const t = timelineOf(make);
  if (!t) throw new AgentHttpError(422, "this clip has no timeline yet; add a segment first");
  if (make.rev < 1) throw new AgentHttpError(422, "save the timeline before rendering");
  const { problems, files } = resolveSources(storeScope,t);
  if (problems.length) throw new AgentHttpError(422, `a source cannot be used: ${problems[0]!.reason}`, null, { problems });
  const fonts = new Map<string, OverlayFont>();
  for (const o of t.overlays) {
    if (o.fontItemId && !fonts.has(o.fontItemId)) {
      const f = loadOverlayFont(o.fontItemId,id=>findItem(id,store),store);
      if (f) fonts.set(o.fontItemId, f);
    }
  }

  // Paths first: a refused path must not leave a queued job row behind (audit 2026-12-09).
  const tag = hex();
  const dir = makePath(make.id, "clip",storeScope);
  const tmp = makePath(make.id, `clip/.render-${tag}.tmp.mp4`,storeScope);
  const final = makePath(make.id, `clip/clip-r${make.rev}-${tag}.mp4`,storeScope);
  const job = createRenderJob(store, make.id);
  const abort = new AbortController();
  let last = 0;
  let finished = false;
  const done = (async () => {
    try {
      mkdirSync(dir.abs, { recursive: true });
      setRenderProgress(store, job.id, 0);
      const out = await renderClip(
        {
          timeline: t,
          sources: files.map((f) => ({ path: f!.file, kind: f!.source.kind })),
          fonts,
          tmpPath: tmp.abs,
          finalPath: final.abs,
          signal: abort.signal,
          onProgress: (p) => {
            if (p - last < 0.02 && p < 1) return;
            last = p;
            setRenderProgress(store, job.id, p);
          },
        },
        g.deps,
      );
      if (abort.signal.aborted) throw new ToolRunError("render cancelled", "aborted", "");
      store.transaction(() => {
        // Stamp the output with the revision this render read.
        makeStore(storeScope).addOutput(make.id, { kind: "mp4", media: { root: "store", path: final.mediaPath }, width: out.width, height: out.height, bytes: out.bytes }, { rev: make.rev });
        finishRenderJob(store, job.id);
      });
    } catch (e) {
      await rm(final.abs, { force: true }).catch(() => undefined);
      const msg =
        e instanceof ToolRunError && e.reason === "aborted"
          ? "render cancelled"
          : e instanceof ToolRunError && e.reason === "timeout"
            ? "render took longer than 3 minutes and was stopped"
            : e instanceof ClipInputError || e instanceof ClipUnavailableError || e instanceof ToolRunError
              ? publicError(e)
              : "render failed";
      if (!(e instanceof ClipInputError || e instanceof ClipUnavailableError || e instanceof ToolRunError)) console.error("[clip] render failed:", e instanceof Error ? e.name : typeof e);
      failRenderJob(store, job.id, msg);
    } finally {
      finished = true;
      g.running.delete(renderKey(storeScope,job.id));
    }
  })();
  // A setup failure ends the async body before this line: do not register a finished job (audit 2026-12-09 #35).
  if (!finished) g.running.set(renderKey(storeScope,job.id), { makeId: make.id, ...storeScope, abort, done });
  return job;
}

/** Cancel the make's running render. True when one was running. */
export const renderKey = (scope: StoreScope, jobId: string) => JSON.stringify([scope.workspaceId,jobId]);

export function cancelRender(makeId: string, scope?: StoreScope): boolean {
  if (process.env.STASH_AUTH_MODE === "google" && !scope) return false;
  for (const r of clipGlobals().running.values()) {
    if (r.makeId === makeId && (!scope || r.workspaceId === scope.workspaceId)) {
      if (scope) {
        const store=getStore(scope);
        store.transaction(() => {
          if (r.userId !== scope.userId) store.assertOwner();
          r.abort.abort();
        });
      } else r.abort.abort();
      return true;
    }
  }
  return false;
}
/** Wait for every render of this process (tests). */
export async function settleRenders(): Promise<void> {
  const g = clipGlobals();
  while (g.running.size) await Promise.allSettled([...g.running.values()].map((r) => r.done));
}
