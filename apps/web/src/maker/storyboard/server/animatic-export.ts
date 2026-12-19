import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { activeRenderJob, createRenderJob, failRenderJob, finishRenderJob, getStore, MakeStore, makePath, setRenderProgress } from "@stash/data";
import { ClipBusyError, ClipUnavailableError, renderClip, resolveFfmpeg, ToolRunError, type RenderClipDeps, type RenderClipResult } from "@stash/maker/clip";
import { ExportLimitError, renderPage, resolveChromium } from "@stash/maker/export";
import { CLIP_LIMITS, EXPORT_LIMITS, type Make, type MakeOutput, type StoreScope } from "@stash/schema";
import { readMakeFrames, type FrameSnapshot } from "@/library/server/export/frame-source";
import { framePageUrl, MakeExportError, readyForOutput } from "@/library/server/export/make-export";
import { clipGlobals, publicError, renderKey, sweepStaleJobs } from "@/maker/clip/server/jobs";
import { holdSnapshot, withHeld } from "@/maker/motion/server/snapshots";
import { animaticTimeline } from "../animatic";

type AnimaticDeps = {
  render?: typeof renderPage; read?: (canvasId: string, makeId: string) => Promise<FrameSnapshot[]>;
  clip?: (input: Parameters<typeof renderClip>[0], deps?: RenderClipDeps) => Promise<RenderClipResult>;
  clipDeps?: RenderClipDeps; makes?: MakeStore; now?: () => Date; signal?: AbortSignal; executablePath?: string | null; deadlineMs?: number;
};

export async function exportAnimatic(storeScope: StoreScope, make: Make, origin: string, deps: AnimaticDeps = {}): Promise<{ make: Make; output: MakeOutput; durationS: number; expectedS: number }> {
  if (make.makeType !== "storyboard") throw new MakeExportError("only a storyboard has an animatic", 404);
  const makes = deps.makes ?? new MakeStore(getStore(storeScope));
  const snaps = await (deps.read ?? readMakeFrames)(make.canvasId, make.id);
  if (!snaps.length) throw new MakeExportError("the storyboard has no shots on its canvas", 404);
  let timeline;
  try { timeline = animaticTimeline(snaps.map((s) => s.frame)); }
  catch (e) { throw new ExportLimitError(e instanceof Error && !("issues" in e) ? e.message : "the board does not fit an animatic (24 shots, 60 s)"); }

  const chromium = deps.executablePath !== undefined ? deps.executablePath : deps.render ? undefined : resolveChromium();
  if (chromium === null) throw new ClipUnavailableError("headless Chromium is not installed (set STASH_CHROMIUM_PATH)");
  if (!deps.clip && !(deps.clipDeps?.bins !== undefined ? deps.clipDeps.bins : resolveFfmpeg())) throw new ClipUnavailableError("ffmpeg is not installed at /opt/homebrew/bin/ffmpeg");

  sweepStaleJobs(storeScope);
  const store = getStore(storeScope), g = clipGlobals();
  if (g.running.size > 0 || activeRenderJob(store)) throw new ClipBusyError("a clip or animatic is already rendering; wait for it to finish");
  const tag = crypto.randomUUID().replaceAll("-", "").slice(0, 12), stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const stills = snaps.map((_, i) => makePath(make.id, `animatic/.shot-${tag}-${i + 1}.png`, storeScope));
  const tmp = makePath(make.id, `animatic/.render-${tag}.tmp.mp4`, storeScope), final = makePath(make.id, `animatic/animatic-${stamp}-${tag}.mp4`, storeScope);
  const job = createRenderJob(store, make.id), budget = Math.min(deps.deadlineMs ?? CLIP_LIMITS.renderTimeoutMs, CLIP_LIMITS.renderTimeoutMs), deadline = Date.now() + budget;
  const abort = new AbortController();
  let timedOut = false, release!: () => void;
  const timer = setTimeout(() => ((timedOut = true), abort.abort()), budget), onCaller = () => abort.abort();
  deps.signal?.addEventListener("abort", onCaller, { once: true });
  if (deps.signal?.aborted) abort.abort();
  g.running.set(renderKey(storeScope, job.id), { makeId: make.id, ...storeScope, abort, done: new Promise<void>((r) => (release = r)) });
  const stopped = () => (timedOut ? new ToolRunError("the animatic ran out of time", "timeout", "") : new ToolRunError("the animatic was cancelled", "aborted", ""));
  const left = () => { if (abort.signal.aborted) throw stopped(); const ms = deadline - Date.now(); if (ms <= 0) { timedOut = true; throw stopped(); } return ms; };
  try {
    mkdirSync(makePath(make.id, "animatic", storeScope).abs, { recursive: true });
    setRenderProgress(store, job.id, 0);
    for (const [i, s] of snaps.entries()) {
      const ms = left(), token = holdSnapshot(make.canvasId, s.frame.id, s);
      const r = await withHeld(token, () => (deps.render ?? renderPage)(
        { url: framePageUrl(origin, make.canvasId, s.frame.id, undefined, token), width: Math.round(s.frame.width), height: Math.round(s.frame.height), format: "png", scale: 1, javaScript: false },
        { executablePath: chromium, limits: { ...EXPORT_LIMITS, timeoutMs: Math.min(EXPORT_LIMITS.timeoutMs, ms), loadTimeoutMs: Math.min(EXPORT_LIMITS.loadTimeoutMs, ms) }, signal: abort.signal },
      ));
      left();
      if (!r.bytes.byteLength) throw new ExportLimitError(`shot ${i + 1} rendered no bytes`);
      writeFileSync(stills[i]!.abs, r.bytes);
      setRenderProgress(store, job.id, (0.5 * (i + 1)) / snaps.length);
    }
    const out = await (deps.clip ?? renderClip)(
      { timeline, sources: stills.map((p) => ({ path: p.abs, kind: "image" as const })), tmpPath: tmp.abs, finalPath: final.abs, signal: abort.signal, onProgress: (p) => setRenderProgress(store, job.id, 0.5 + p / 2) },
      { ...deps.clipDeps, timeoutMs: left() },
    );
    left();
    const next = store.transaction(() => {
      const current = makes.get(make.id);
      if (!current) throw new MakeExportError("unknown make", 404);
      readyForOutput(makes, current);
      const updated = makes.addOutput(make.id, { kind: "mp4", media: { root: "store", path: final.mediaPath }, width: out.width, height: out.height, bytes: out.bytes });
      finishRenderJob(store, job.id);
      return updated;
    });
    return { make: next, output: next.outputs.at(-1)!, durationS: out.durationS, expectedS: out.expectedS };
  } catch (e) {
    await rm(final.abs, { force: true }).catch(() => undefined);
    const err = abort.signal.aborted ? stopped() : e;
    failRenderJob(store, job.id, publicError(err));
    throw err;
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", onCaller);
    await Promise.all([...stills, tmp].map((p) => rm(p.abs, { force: true }).catch(() => undefined)));
    g.running.delete(renderKey(storeScope, job.id));
    release();
  }
}
