import type { StoreScope } from "@stash/schema";
/** Orphan upload cleanup for POST /api/uploads (REVIEW.md #29). */
import { getIdentityStore, sweepOrphanUploads, allUploadPathsForMaintenance } from "@stash/data";

/** At most one orphan sweep per hour per process (REVIEW.md #29). */
const SWEEP_EVERY_MS = 60 * 60 * 1000;
const SWEPT = Symbol.for("stash.uploads.lastSweep");
type G = typeof globalThis & { [SWEPT]?: number };

/** Remove day-old uploads no item uses (abandoned /new drafts). Best-effort: never fails the upload. */
export function sweepUploadsSometimes(_storeScope: StoreScope, now = Date.now()): void {
  const g = globalThis as G;
  if (g[SWEPT] !== undefined && now - g[SWEPT] < SWEEP_EVERY_MS) return;
  g[SWEPT] = now;
  try {
    sweepOrphanUploads(allUploadPathsForMaintenance(getIdentityStore()), undefined, now);
  } catch (e) {
    console.warn("upload sweep failed:", e instanceof Error ? e.message : e);
  }
}
