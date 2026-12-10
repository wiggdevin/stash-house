/**
 * N11b: which built section a canvas pick is in, for the sections list (SitePlanner's "Picked" strip and row reveal).
 *
 * The pick counts by the frame bar's rule (structure.ts): a canvas pick on the site's own canvas and owner frame, for
 * the site's make at the rev and page that frame shows now, whose reported section key is a section of that page in
 * the site state; never inferred from a tag, a name or an index. A site with an unkeyed section counts nothing. A pick
 * in the shared header or footer says so. Panel picks and picks in page views (other frames) count nothing.
 */
import type { SiteState } from "@stash/schema";
import type { SelectionEntry } from "./selection-store";
import { isLegacySite } from "./structure";

export type SectionAtPick =
  | { kind: "section"; seq: number; makeId: string; key: string; name: string }
  | { kind: "shared"; seq: number; makeId: string; part: "header" | "footer" };

/** The section of the current pick on the site's owner frame, or null (nothing to show). */
export function sectionAtPick(input: {
  entry: SelectionEntry | null;
  /** The site state of the make the list shows; its canvasId / frameId name the owner frame. */
  state: SiteState | null;
  /** The page path the owner frame shows now (null: it draws no page). */
  showing: string | null;
}): SectionAtPick | null {
  const { entry, state, showing } = input;
  if (!entry?.where || !state || !showing || state.rev < 1) return null;
  const { owner, selection, where } = entry;
  if (owner.surface !== "canvas" || owner.canvasId !== state.canvasId || owner.frameId !== state.frameId) return null;
  if (state.makeId !== selection.makeId || state.rev !== selection.rev || selection.page !== showing) return null;
  if (isLegacySite(state)) return null;
  if (where.shared) return where.section === null ? { kind: "shared", seq: entry.seq, makeId: selection.makeId, part: where.shared } : null;
  if (!where.section) return null;
  const built = state.spec!.pages.find((p) => p.path === showing)?.sections.find((s) => s.key === where.section);
  if (!built) return null;
  return { kind: "section", seq: entry.seq, makeId: selection.makeId, key: where.section, name: built.name || where.section };
}
