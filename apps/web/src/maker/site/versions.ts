import { targetedChangesSinceBuild, type SiteState } from "@stash/schema";

export function contentRev(state: SiteState, rev: number): number {
  const byRev = new Map(state.versions.map((v) => [v.rev, v]));
  const seen = new Set<number>();
  let r = rev;
  while (!seen.has(r)) {
    seen.add(r);
    const v = byRev.get(r);
    if (v?.kind !== "restore" || typeof v.fromRev !== "number" || v.fromRev >= r) break;
    r = v.fromRev;
  }
  return r;
}

export function stepBackTarget(state: SiteState): number | null {
  if (state.rev < 1) return null;
  const shown = contentRev(state, state.rev);
  return state.versions.find((v) => v.rev < shown && contentRev(state, v.rev) < shown)?.rev ?? null;
}

export const editsSinceBuild = (state: SiteState): number | null => targetedChangesSinceBuild(state.versions, state.rev);
export const EDITS_UNKNOWN = Number.POSITIVE_INFINITY;
export const replaceQuestion = (count: number): string => (count === EDITS_UNKNOWN ? "Replace the edits?" : `Replace ${count} edit${count === 1 ? "" : "s"}?`);
export const specHoldsEdits = (state: SiteState): boolean => state.versions.find((v) => v.rev === state.rev)?.specSync === true;
export const canvasSourced = (state: SiteState): boolean => state.versions.some((v) => v.kind === "build" && v.source !== "spec");
