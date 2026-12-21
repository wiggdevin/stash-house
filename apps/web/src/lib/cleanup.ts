import { deleteUploads } from "@stash/data";

/**
 * Runs one clean-up step after a failure. A step that throws is logged, never thrown, so the error the caller goes on
 * to report stays the original one and the remaining steps still run.
 */
export function cleanupStep(what: string, run: () => void): void {
  try { run(); } catch (e) { console.warn(`stash: could not ${what}:`, e); }
}

/** Removes uploads during clean-up (cleanupStep). */
export function discardUploads(paths: string[], store: Parameters<typeof deleteUploads>[1]): void {
  cleanupStep(`remove uploads ${paths.join(", ")}`, () => deleteUploads(paths, store));
}
