import { activeRenderJob, createRenderJob, failRenderJob, finishRenderJob, getStore, latestRenderJob, makePath } from "@stash/data";
import { ClipUnavailableError, resolveFfmpeg, ToolRunError } from "@stash/maker/clip";
import { resolveChromium } from "@stash/maker/export";
import { MotionRenderError, MotionUnavailableError, renderMotion, type RenderMotionDeps } from "@stash/maker/motion";
import { MOTION_DEFAULTS, type Make, type RenderJob, type StoreScope } from "@stash/schema";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { AgentHttpError } from "@/agent-server/errors";
import { readFrame, type FrameSnapshot } from "@/library/server/export/frame-source";
import { readyForOutput } from "@/library/server/export/make-export";
import { cancelRender, clipGlobals, launchRenderJob, renderFailMessage, renderHex, sweepStaleJobs } from "@/maker/clip/server/jobs";
import { loadMakeOf, makeStore, newestMp4 } from "@/maker/clip/server/state";
import { poseCss } from "@/maker/node-css";
import type { MotionRenderState } from "../api";
import { motionFingerprint, motionSpec, type MotionSpec } from "../fingerprint";
import { motionFile } from "./output";
import { dropSnapshot, holdSnapshot, SnapshotLimitError } from "./snapshots";

const KEY = Symbol.for("stash.motion-render");
export const motionTestHooks = () => ((globalThis as typeof globalThis & { [KEY]?: { deps?: RenderMotionDeps; read?: typeof readFrame } })[KEY] ??= {});
export const loadMotionMake = (storeScope: StoreScope, makeId: string): Make => loadMakeOf(storeScope, makeId, "motion", "motion graphic");
export const cancelMotionRender = (makeId: string, scope?: StoreScope): boolean => cancelRender(makeId, scope);

export function motionState(storeScope: StoreScope, make: Make): MotionRenderState & { outputJobId: string | null } {
  const output = newestMp4(make);
  const spec = motionSpec(make);
  const path = output && "path" in output.media ? output.media.path : null;
  const job = latestRenderJob(getStore(storeScope), make.id);
  const outputJobId = job?.status === "done" && path === makePath(make.id, motionFile(job.id), storeScope).mediaPath ? job.id : null;
  return { job, outputJobId, output, fingerprint: spec && path === spec.path ? spec.fingerprint : null };
}

const fingerprintOf = (s: FrameSnapshot) => motionFingerprint(s.frame, s.children);

async function readMotionFrame(make: Make): Promise<FrameSnapshot> {
  let snap: FrameSnapshot | null;
  try { snap = await (motionTestHooks().read ?? readFrame)(make.canvasId, make.frameId); }
  catch (e) { if (e instanceof CanvasPeerError) throw new AgentHttpError(503, `the canvas is not available: ${e.message}`); throw e; }
  if (!snap) throw new AgentHttpError(404, "the motion frame is no longer on its canvas");
  if (snap.frame.makeType !== "motion") throw new AgentHttpError(422, "that frame is not a motion frame");
  return snap;
}

export async function startMotionRender(storeScope: StoreScope, make: Make, origin: string): Promise<RenderJob> {
  sweepStaleJobs(storeScope);
  if (!resolveFfmpeg()) throw new AgentHttpError(503, "ffmpeg is not installed at /opt/homebrew/bin/ffmpeg");
  const chromium = motionTestHooks().deps?.executablePath;
  if (!(chromium === undefined ? resolveChromium() : chromium)) throw new AgentHttpError(503, "headless Chromium is not installed (set STASH_CHROMIUM_PATH)");
  const g = clipGlobals();
  const store = getStore(storeScope);
  const checkSlot = () => { if (g.running.size > 0 || activeRenderJob(store)) throw new AgentHttpError(429, "another render is running; wait for it to finish"); };
  checkSlot();
  const snap = await readMotionFrame(make);
  const fingerprint = fingerprintOf(snap);
  checkSlot();

  const tag = renderHex();
  const dir = makePath(make.id, "motion", storeScope);
  const framesDir = makePath(make.id, `motion/.frames-${tag}`, storeScope);
  const tmp = makePath(make.id, `motion/.render-${tag}.tmp.mp4`, storeScope);
  if (!makeStore(storeScope).get(make.id)) throw new AgentHttpError(404, "make not found");
  const job = createRenderJob(store, make.id);
  const final = makePath(make.id, motionFile(job.id), storeScope);
  let snapshot: string;
  try { snapshot = holdSnapshot(make.canvasId, make.frameId, snap); }
  catch (e) {
    failRenderJob(store, job.id, e instanceof SnapshotLimitError ? e.message : "render failed");
    if (e instanceof SnapshotLimitError) throw new AgentHttpError(429, e.message);
    throw e;
  }

  const animated = snap.children.filter((node) => node.anim?.length);
  return launchRenderJob({
    scope: storeScope, store, makeId: make.id, job, dirAbs: dir.abs, finalAbs: final.abs, logTag: "motion",
    onCleanup: () => dropSnapshot(snapshot),
    run: async ({ abort, progress }) => {
      const out = await renderMotion({
        origin, canvasId: make.canvasId, frameId: make.frameId, snapshot,
        poses: (t) => animated.map((node) => ({ id: node.id, css: poseCss(node, t) })),
        width: snap.frame.width, height: snap.frame.height, durationS: snap.frame.durationS ?? MOTION_DEFAULTS.durationS, fps: snap.frame.fps ?? MOTION_DEFAULTS.fps,
        framesDir: framesDir.abs, tmpPath: tmp.abs, finalPath: final.abs, signal: abort.signal,
        onProgress: (p) => progress(Math.min(0.99, p)),
      }, motionTestHooks().deps);
      const after = await readMotionFrame(make).catch(() => null);
      if (!after || fingerprintOf(after) !== fingerprint) throw new MotionRenderError("the frame was edited during the render; render again");
      if (abort.signal.aborted) throw new MotionRenderError("render cancelled");
      store.transaction(() => {
        const ms = makeStore(storeScope);
        const cur = ms.get(make.id);
        if (!cur) throw new MotionRenderError("make not found");
        const ready = readyForOutput(ms, cur);
        const kept = (ready.spec?.motion ?? {}) as Record<string, unknown>;
        ms.update(make.id, { spec: { ...(ready.spec ?? {}), motion: { ...kept, ...({ fingerprint, path: final.mediaPath } satisfies MotionSpec) } } });
        ms.addOutput(make.id, { kind: "mp4", media: { root: "store", path: final.mediaPath }, width: out.width, height: out.height, bytes: out.bytes });
        finishRenderJob(store, job.id);
      });
    },
    formatError: (e, aborted) => (aborted ? "render cancelled" : renderFailMessage(e, (x) => x instanceof MotionRenderError || x instanceof MotionUnavailableError || x instanceof ClipUnavailableError || x instanceof ToolRunError)),
  });
}
