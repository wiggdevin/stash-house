/**
 * Frame-bar structure actions (S3b-2b decision 10): Remove section, Move up, Move down and Remove element for the
 * element picked in the frame's preview. Pure: what the pick may do, and the one batch each action sends.
 *
 * A pick qualifies only when it is a canvas pick on this exact owner frame (never a page view, a panel pick or another
 * frame's), on an unlocked frame, for the frame's make at the rev and page the frame shows now. Its section comes from
 * the key the preview reported, and counts only when that key is a section of the shown page in the site state; it is
 * never inferred from a tag, a name or an index. A pick in the shared header or footer has no section.
 * The target is captured at the first click; `sameTarget` is the recheck on confirmation. The batch carries the
 * captured rev as its expectRev.
 *
 * Fix batch: Remove element is offered only for an element the writer can remove, read from the read projection of
 * the picked fragment at the picked rev (the writer's own listing: it never lists a generated wrapper or a repaired
 * node, and marks an authored root that must stay). The fragment must agree with where the preview said the pick is.
 * No read, a read of another rev or a cut-short read: unavailable (fail closed). A site with an unkeyed section takes
 * no structure action at all (the writer refuses them there); the menu says so instead.
 */
import { isSitePageView } from "@stash/doc";
import { SITE_NEEDS_REBUILD, type FrameNode, type SiteRead, type SiteState, type SiteWriteOp } from "@stash/schema";
import { tagLabel } from "./outline";
import type { SelectionEntry, SelectionWhere } from "./selection-store";

export type StructureSection = { key: string; name: string; index: number; count: number; prev: string | null; next: string | null };
export type StructureTarget = {
  seq: number;
  makeId: string;
  rev: number;
  page: string;
  pageTitle: string;
  stashId: string;
  tag: string;
  text: string;
  shared: "header" | "footer" | null;
  section: StructureSection | null;
  /** Remove element: the fragment part the read verified the element in, or null when it is not removable or unknown. */
  removable: "header" | "section" | "footer" | null;
  /** The site has an unkeyed section: no structure action applies (LEGACY_HELP says why). */
  legacy: boolean;
};

/** The help a site with an unkeyed section shows in place of the structure actions. */
export const LEGACY_HELP = `${SITE_NEEDS_REBUILD.message}. ${SITE_NEEDS_REBUILD.action} to use section and element actions.`;

/** True when a page of the site has a section without a key (the writer refuses every structure action there). */
export const isLegacySite = (state: SiteState): boolean => !state.spec || state.spec.pages.some((p) => p.sections.some((s) => !s.key));

/**
 * The read that decides Remove element for a pick: the picked fragment of the picked page, keyed by the picked rev.
 * Null when there is nothing to read (no place reported, another make or rev, or a site that takes no action).
 */
export function structureRead(entry: SelectionEntry | null, state: SiteState | null): { key: readonly unknown[]; page: string; section: string } | null {
  if (!entry?.where || !state || isLegacySite(state) || entry.selection.makeId !== state.makeId || entry.selection.rev !== state.rev) return null;
  const { selection, where } = entry;
  const section = where.shared ? `@${where.shared}` : where.section;
  if (!section) return null;
  return { key: ["site-read", selection.makeId, selection.rev, selection.page, section], page: selection.page, section };
}

/** Where the read lists the element, when that agrees with where the preview said it is and the writer can remove it. */
function removableIn(read: SiteRead | undefined, rev: number, page: string, stashId: string, where: SelectionWhere): StructureTarget["removable"] {
  if (!read || read.rev !== rev) return null;
  for (const f of read.fragments) {
    if (f.page !== page) continue;
    const el = f.elements.find((e) => e.stashId === stashId);
    if (!el) continue;
    const agrees = where.shared ? where.section === null && f.part === where.shared : f.part === "section" && f.key !== null && f.key === where.section;
    return agrees && el.removable !== false ? f.part : null;
  }
  return null;
}
export type StructureAction = "remove-section" | "move-up" | "move-down" | "remove-element";

/** True when this frame can offer the actions at all: an unlocked owner frame showing its build. Never depends on a pick. */
export function offersStructure(frame: FrameNode, state: SiteState | null, showing: string | null): boolean {
  return !!state && !!showing && state.rev > 0 && !frame.locked && !isSitePageView(frame);
}

/** The target of the current pick on this frame, or null when the pick does not qualify. */
export function structureTarget(input: {
  entry: SelectionEntry | null;
  canvasId: string;
  frame: FrameNode;
  /** The site state, only when it is owned by this canvas and frame (`owns`). */
  state: SiteState | null;
  /** The page path the frame shows now. */
  showing: string | null;
  /** The answer of `structureRead` for this pick, when there is one. */
  read?: SiteRead;
}): StructureTarget | null {
  const { entry, canvasId, frame, state, showing, read } = input;
  if (!entry || !entry.where || !offersStructure(frame, state, showing)) return null;
  const { owner, selection, where } = entry;
  if (owner.surface !== "canvas" || owner.canvasId !== canvasId || owner.frameId !== frame.id) return null;
  if (frame.makeId !== selection.makeId || state!.makeId !== selection.makeId || state!.rev !== selection.rev || selection.page !== showing) return null;
  const info = state!.pages.find((p) => p.path === showing);
  if (!info) return null;
  return {
    seq: entry.seq,
    makeId: selection.makeId,
    rev: selection.rev,
    page: selection.page,
    pageTitle: info.title || info.path,
    stashId: selection.stashId,
    tag: selection.tag,
    text: selection.text,
    shared: where.shared,
    section: where.shared || !where.section ? null : sectionOf(state!, showing!, where.section),
    removable: removableIn(read, selection.rev, selection.page, selection.stashId, where),
    legacy: isLegacySite(state!),
  };
}

function sectionOf(state: SiteState, page: string, key: string): StructureSection | null {
  const keys = (state.spec?.pages.find((p) => p.path === page)?.sections ?? []).map((s) => ({ key: s.key ?? null, name: s.name ?? null }));
  const index = keys.findIndex((s) => s.key === key);
  if (index < 0) return null;
  return {
    key,
    name: keys[index]!.name || key,
    index,
    count: keys.length,
    prev: index > 0 ? keys[index - 1]!.key : null,
    next: index < keys.length - 1 ? keys[index + 1]!.key : null,
  };
}

/** Whether an action is available for the target (a move needs a keyed neighbour; the last section stays). */
export function canDo(t: StructureTarget, action: StructureAction): boolean {
  if (t.legacy) return false;
  if (action === "remove-element") return t.removable !== null;
  if (!t.section) return false;
  if (action === "remove-section") return t.section.count > 1;
  if (action === "move-up") return !!t.section.prev;
  return !!t.section.next;
}

/** The one batch an action sends. */
export function structureOps(t: StructureTarget, action: StructureAction): SiteWriteOp[] {
  if (action === "remove-element") return [{ op: "remove_element", page: t.page, stashId: t.stashId }];
  const s = t.section!;
  if (action === "remove-section") return [{ op: "remove_section", key: s.key }];
  if (action === "move-up") return [{ op: "move", key: s.key, position: { before: s.prev! } }];
  return [{ op: "move", key: s.key, position: { after: s.next! } }];
}

/** The confirmation question of a remove: the section's name, or the element's kind (the outline's label) and text and its all-pages effect. */
export function removeQuestion(t: StructureTarget, action: "remove-section" | "remove-element"): string {
  if (action === "remove-section") return `Remove the section “${t.section!.name}” from ${t.pageTitle}?`;
  const text = t.text.trim().replace(/\s+/g, " ");
  // The kind without a heading's level ("the heading", not "the heading 2"); the outline keeps its labels.
  const kind = `the ${tagLabel(t.tag).replace(/ [1-6]$/, "").toLowerCase()}`;
  const what = text ? `${kind} “${text.length > 40 ? `${text.slice(0, 39)}…` : text}”` : kind;
  // The all-pages wording only for a part the read verified as shared.
  return t.removable === "header" || t.removable === "footer" ? `Remove ${what} from the ${t.removable} on every page?` : `Remove ${what} from ${t.pageTitle}?`;
}

/**
 * The recheck on confirmation: the same pick (sequence), make, rev, page, element and section neighbours. Removability
 * comes from the element read, which may answer after a section question opens, so it counts for Remove element only.
 */
export function sameTarget(a: StructureTarget, b: StructureTarget | null, action: StructureAction): boolean {
  return (
    !!b &&
    a.seq === b.seq &&
    a.makeId === b.makeId &&
    a.rev === b.rev &&
    a.page === b.page &&
    a.stashId === b.stashId &&
    a.shared === b.shared &&
    (action !== "remove-element" || a.removable === b.removable) &&
    a.legacy === b.legacy &&
    a.section?.key === b.section?.key &&
    a.section?.prev === b.section?.prev &&
    a.section?.next === b.section?.next &&
    a.section?.count === b.section?.count
  );
}
