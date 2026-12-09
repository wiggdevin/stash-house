/** Version arithmetic for a site (Maker-D), shared by the editor and the action controller. */
import { targetedChangesSinceBuild, type SiteState } from "@stash/schema";

/** The rev whose content a version shows: a restore stands for the rev it copied (followed through chains). */
export function contentRev(state: SiteState, rev: number): number {
  const byRev = new Map(state.versions.map((v) => [v.rev, v]));
  let r = rev;
  for (let i = 0; i < 50; i++) {
    const v = byRev.get(r);
    if (v?.kind !== "restore" || v.fromRev === null || v.fromRev >= r) break;
    r = v.fromRev;
  }
  return r;
}

/** The rev a step back restores: the newest version older than what the current one shows, or null at the start. */
export function stepBackTarget(state: SiteState): number | null {
  if (state.rev < 1) return null;
  const shown = contentRev(state, state.rev);
  for (const v of state.versions) if (v.rev < shown && contentRev(state, v.rev) < shown) return v.rev;
  return null;
}

/**
 * Targeted changes (text edits and section rebuilds) the current version holds on top of the newest build, through
 * restores (S3b-1 decision 13: the same count the build route uses). "Replace from canvas" replaces them, so it asks.
 * Null when the listed versions cannot settle it (verify R1): unknown, which asks as if there were changes.
 */
export function editsSinceBuild(state: SiteState): number | null {
  return targetedChangesSinceBuild(state.versions, state.rev);
}

/** The confirm count of an unknown number of targeted changes: it asks, without a number (verify R1). */
export const EDITS_UNKNOWN = Number.POSITIVE_INFINITY;

/** The question a build that would replace `count` targeted changes asks. */
export const replaceQuestion = (count: number): string => (count === EDITS_UNKNOWN ? "Replace the edits?" : `Replace ${count} edit${count === 1 ? "" : "s"}?`);

/** The current version's stored description holds its edits (S3b-1 decision 1), so Build again keeps them. */
export function specHoldsEdits(state: SiteState): boolean {
  return state.versions.find((v) => v.rev === state.rev)?.specSync === true;
}

/** A site built from canvas frames at least once: it offers "Replace from canvas" (S3b-1 decision 13). */
export function canvasSourced(state: SiteState): boolean {
  return state.versions.some((v) => v.kind === "build" && v.source !== "spec");
}
