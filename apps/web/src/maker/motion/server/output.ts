import { getRenderJob, getStore, makePath, MakeStore } from "@stash/data";
import { mediaUrl, type MotionRenderRef, type StoreScope } from "@stash/schema";

// The final file belongs to exactly one job, even when two renders have the same fingerprint.
export const motionFile = (jobId: string) => `motion/motion-${jobId}.mp4`;

export function motionOutput(scope: StoreScope, canvasId: string, { makeId, jobId }: MotionRenderRef) {
  const store = getStore(scope);
  const job = getRenderJob(store, jobId);
  if (job?.status !== "done" || job.makeId !== makeId) return null;
  const make = new MakeStore(store).get(makeId);
  if (make?.makeType !== "motion" || make.canvasId !== canvasId) return null;
  const { mediaPath } = makePath(makeId, motionFile(jobId), scope);
  const out = make.outputs.find(o => o.kind === "mp4" && o.media.root === "store" && o.media.path === mediaPath);
  return out ? { ...out, url: mediaUrl(out.media) } : null;
}
