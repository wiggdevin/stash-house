/** Version arithmetic for a site (Maker-D), shared by the editor and the action controller. */
import type { SiteState } from "@stash/schema";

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

/** Text edits the current version holds on top of the newest build: a rebuild replaces them, so the editor asks. */
export function editsSinceBuild(state: SiteState): number {
  const build = state.versions.find((v) => v.kind === "build");
  if (!build) return 0;
  const shown = contentRev(state, state.rev);
  return state.versions.filter((v) => v.kind === "edit" && v.rev > build.rev && v.rev <= shown).length;
}
