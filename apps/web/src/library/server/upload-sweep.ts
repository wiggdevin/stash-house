import type { StoreScope } from "@stash/schema";
import { getIdentityStore, sweepWorkspaceUploads } from "@stash/data";

const SWEPT = Symbol.for("stash.uploads.lastSweep");

export function sweepUploadsSometimes(_storeScope: StoreScope, now = Date.now()): void {
  const g = globalThis as typeof globalThis & { [SWEPT]?: number };
  if (g[SWEPT] !== undefined && now - g[SWEPT] < 3_600_000) return;
  g[SWEPT] = now;
  try { sweepWorkspaceUploads(getIdentityStore(), now); }
  catch (e) { console.warn("upload sweep failed:", e instanceof Error ? e.message : e); }
}
