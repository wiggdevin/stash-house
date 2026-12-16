import type { StoreScope } from "@stash/schema";
/**
 * Motion render jobs in this process (M2). They share the clip renders' slot: one render of any kind at a time on this
 * machine (CLIP_LIMITS.concurrency), rows in `render_jobs`, and the running map on `clipGlobals()`, so the clip sweep
 * that fails a dead process's jobs never fails a live motion render.
 *
 * When to render again: a motion make's rev changes only when an output is added, so the rev cannot say that an MP4 is
 * older than the frame. The job hashes the frame (`motionFingerprint`) when it starts and again when the MP4 is ready;
 * a frame edited during the render fails the job ("edited during the render"). A finished MP4 stores the hash with its
 * path in `spec.motion`, and the panel compares it with the live frame to show "older than your edits".
 */
import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { activeRenderJob, createRenderJob, failRenderJob, finishRenderJob, getStore, latestRenderJob, makePath, setRenderProgress } from "@stash/data";
import { ClipUnavailableError, resolveFfmpeg, ToolRunError } from "@stash/maker/clip";
import { resolveChromium } from "@stash/maker/export";
import { MotionRenderError, MotionUnavailableError, renderMotion, type RenderMotionDeps } from "@stash/maker/motion";
import { MakeIdSchema, MOTION_DEFAULTS, type Make, type RenderJob } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { readFrame, type FrameSnapshot } from "@/library/server/export/frame-source";
import { readyForOutput } from "@/library/server/export/make-export";
import { clipGlobals, publicError, sweepStaleJobs, renderKey, cancelRender } from "@/maker/clip/server/jobs";
import { makeStore, newestMp4 } from "@/maker/clip/server/state";
import { poseCss } from "@/maker/node-css";
import type { MotionRenderState } from "../api";
import { motionFingerprint, motionSpec, type MotionSpec } from "../fingerprint";
import { motionFile } from "./output";
import { dropSnapshot, holdSnapshot, SnapshotLimitError } from "./snapshots";


const KEY = Symbol.for("stash.motion-render");
type G = typeof globalThis & { [KEY]?: { deps?: RenderMotionDeps; read?: typeof readFrame } };
/** Tests swap the engine's deps and the frame read. */
export const motionTestHooks = () => ((globalThis as G)[KEY] ??= {});

export function loadMotionMake(storeScope: StoreScope, makeId: string): Make {
  if (!MakeIdSchema.safeParse(makeId).success) throw new AgentHttpError(404, "make not found");
  const make = makeStore(storeScope).get(makeId);
  if (!make) throw new AgentHttpError(404, "make not found");
  if (make.makeType !== "motion") throw new AgentHttpError(422, `this make is a ${make.makeType}, not a motion graphic`);
  return make;
}


/** The latest job, the newest MP4 and the fingerprint stored for exactly that MP4 (else null). */
export function motionState(storeScope: StoreScope, make: Make): MotionRenderState & { outputJobId: string | null } {
  const output = newestMp4(make);
  const spec = motionSpec(make);
  const path = output && "path" in output.media ? output.media.path : null;
  const job = latestRenderJob(getStore(storeScope), make.id);
  // The panel may keep showing an earlier MP4 while a job runs. The tool must never claim it.
  const outputJobId = job?.status === "done" && path === makePath(make.id, motionFile(job.id), storeScope).mediaPath ? job.id : null;
  return { job, outputJobId, output, fingerprint: spec && path === spec.path ? spec.fingerprint : null };
}

const fingerprintOf = (s: FrameSnapshot) => motionFingerprint(s.frame, s.children);

async function readMotionFrame(make: Make): Promise<FrameSnapshot> {
  let snap: FrameSnapshot | null;
  try {
    snap = await (motionTestHooks().read ?? readFrame)(make.canvasId, make.frameId);
  } catch (e) {
    if (e instanceof CanvasPeerError) throw new AgentHttpError(503, `the canvas is not available: ${e.message}`);
    throw e;
  }
  if (!snap) throw new AgentHttpError(404, "the motion frame is no longer on its canvas");
  if (snap.frame.makeType !== "motion") throw new AgentHttpError(422, "that frame is not a motion frame");
  return snap;
}

const hex = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

function failMessage(e: unknown): string {
  if (e instanceof ToolRunError && e.reason === "aborted") return "render cancelled";
  if (e instanceof ToolRunError && e.reason === "timeout") return "render took longer than 3 minutes and was stopped";
  if (e instanceof MotionRenderError || e instanceof MotionUnavailableError || e instanceof ClipUnavailableError || e instanceof ToolRunError) return publicError(e);
  return "render failed";
}

/** Start a render of the make's frame as it is now. Answers the queued job; the work continues in the background. */
export async function startMotionRender(storeScope: StoreScope, make: Make, origin: string): Promise<RenderJob> {
  sweepStaleJobs(storeScope);
  if (!resolveFfmpeg()) throw new AgentHttpError(503, "ffmpeg is not installed at /opt/homebrew/bin/ffmpeg");
  const chromium = motionTestHooks().deps?.executablePath;
  if (!(chromium === undefined ? resolveChromium() : chromium)) throw new AgentHttpError(503, "headless Chromium is not installed (set STASH_CHROMIUM_PATH)");
  const g = clipGlobals();
  const store = getStore(storeScope);
  if (g.running.size > 0 || activeRenderJob(store)) throw new AgentHttpError(429, "another render is running; wait for it to finish");
  const snap = await readMotionFrame(make);
  const fingerprint = fingerprintOf(snap);
  const durationS = snap.frame.durationS ?? MOTION_DEFAULTS.durationS;
  const fps = snap.frame.fps ?? MOTION_DEFAULTS.fps;
  // The frame read awaited: check the slot again before taking it.
  if (g.running.size > 0 || activeRenderJob(store)) throw new AgentHttpError(429, "another render is running; wait for it to finish");

  const tag = hex();
  const dir = makePath(make.id, "motion",storeScope);
  const framesDir = makePath(make.id, `motion/.frames-${tag}`,storeScope);
  const tmp = makePath(make.id, `motion/.render-${tag}.tmp.mp4`,storeScope);
  // The make can be deleted while the frame read awaits; its job row would then fail on the foreign key (verify R7).
  if (!makeStore(storeScope).get(make.id)) throw new AgentHttpError(404, "make not found");
  const job = createRenderJob(store, make.id);
  const final = makePath(make.id, motionFile(job.id), storeScope);
  // Every frame page of this render draws from this one copy (3z B2), not from the live canvas. Held only once the job
  // row exists, so the finally below always drops it; a hold past the cap fails the job it just queued (verify R7).
  let snapshot: string;
  try {
    snapshot = holdSnapshot(make.canvasId, make.frameId, snap);
  } catch (e) {
    failRenderJob(store, job.id, e instanceof SnapshotLimitError ? e.message : "render failed");
    if (e instanceof SnapshotLimitError) throw new AgentHttpError(429, e.message);
    throw e;
  }
  const abort = new AbortController();
  const animated = snap.children.filter((node) => node.anim?.length);
  let last = 0;
  let finished = false;
  const done = (async () => {
    try {
      mkdirSync(dir.abs, { recursive: true });
      setRenderProgress(store, job.id, 0);
      const out = await renderMotion(
        {
          origin,
          canvasId: make.canvasId,
          frameId: make.frameId,
          snapshot,
          poses: (t) => animated.map((node) => ({ id: node.id, css: poseCss(node, t) })),
          width: snap.frame.width,
          height: snap.frame.height,
          durationS,
          fps,
          framesDir: framesDir.abs,
          tmpPath: tmp.abs,
          finalPath: final.abs,
          signal: abort.signal,
          onProgress: (p) => {
            if (p - last < 0.02 && p < 1) return;
            last = p;
            setRenderProgress(store, job.id, Math.min(0.99, p));
          },
        },
        motionTestHooks().deps,
      );
      // The video shows the copy taken at the start; a frame edited since then makes that video out of date.
      const after = await readMotionFrame(make).catch(() => null);
      if (!after || fingerprintOf(after) !== fingerprint) throw new MotionRenderError("the frame was edited during the render; render again");
      // A cancel that came during the encode or the check above publishes nothing (3z W6). No await from here on.
      if (abort.signal.aborted) throw new MotionRenderError("render cancelled");
      store.transaction(() => {
        const ms = makeStore(storeScope);
        const cur = ms.get(make.id);
        if (!cur) throw new MotionRenderError("make not found");
        // A motion make stays at rev 0 until its first output (its steps live in Yjs).
        const ready = readyForOutput(ms, cur);
        // Other motion keys stay: a poster an export recorded carries its own fingerprint, which save checks (audit wave 3).
        const kept = (ready.spec?.motion ?? {}) as Record<string, unknown>;
        ms.update(make.id, { spec: { ...(ready.spec ?? {}), motion: { ...kept, ...({ fingerprint, path: final.mediaPath } satisfies MotionSpec) } } });
        ms.addOutput(make.id, { kind: "mp4", media: { root: "store", path: final.mediaPath }, width: out.width, height: out.height, bytes: out.bytes });
        finishRenderJob(store, job.id);
      });
    } catch (e) {
      await rm(final.abs, { force: true }).catch(() => undefined);
      const msg = abort.signal.aborted ? "render cancelled" : failMessage(e);
      if (msg === "render failed") console.error("[motion] render failed:", e instanceof Error ? e.name : typeof e);
      failRenderJob(store, job.id, msg);
    } finally {
      finished = true;
      dropSnapshot(snapshot);
      g.running.delete(renderKey(storeScope,job.id));
    }
  })();
  // Same tick as createRenderJob: the clip sweep never sees this job without its running entry. A setup failure that
  // ended the body before its first await is not registered.
  if (!finished) g.running.set(renderKey(storeScope,job.id), { makeId: make.id, ...storeScope, abort, done });
  return job;
}

/** Cancel the make's running render. True when one was running. */
export function cancelMotionRender(makeId: string, scope?: StoreScope): boolean {
  return cancelRender(makeId,scope);
}
