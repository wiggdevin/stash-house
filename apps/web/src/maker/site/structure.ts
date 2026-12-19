import { isSitePageView } from "@stash/doc";
import { SITE_NEEDS_REBUILD, type FrameNode, type SiteRead, type SiteState, type SiteWriteOp } from "@stash/schema";
import { tagLabel } from "./outline";
import type { SelectionEntry, SelectionWhere } from "./selection-store";

export type StructureSection = { key: string; name: string; index: number; count: number; prev: string | null; next: string | null };
export type StructureTarget = {
  seq: number; makeId: string; rev: number; page: string; pageTitle: string; stashId: string; tag: string; text: string;
  shared: "header" | "footer" | null; section: StructureSection | null;
  removable: "header" | "section" | "footer" | null; legacy: boolean;
};
export type StructureAction = "remove-section" | "move-up" | "move-down" | "remove-element";

export const LEGACY_HELP = `${SITE_NEEDS_REBUILD.message}. ${SITE_NEEDS_REBUILD.action} to use section and element actions.`;
export const isLegacySite = (state: SiteState): boolean => !state.spec || state.spec.pages.some((p) => p.sections.some((s) => !s.key));
export const offersStructure = (frame: FrameNode, state: SiteState | null, showing: string | null): boolean =>
  !!state && !!showing && state.rev > 0 && !frame.locked && !isSitePageView(frame);

export function structureRead(entry: SelectionEntry | null, state: SiteState | null): { key: readonly unknown[]; page: string; section: string } | null {
  if (!entry?.where || !state || isLegacySite(state) || entry.selection.makeId !== state.makeId || entry.selection.rev !== state.rev) return null;
  const section = entry.where.shared ? `@${entry.where.shared}` : entry.where.section;
  return section ? { key: ["site-read", entry.selection.makeId, entry.selection.rev, entry.selection.page, section], page: entry.selection.page, section } : null;
}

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

function sectionOf(state: SiteState, page: string, key: string): StructureSection | null {
  const keys = (state.spec?.pages.find((p) => p.path === page)?.sections ?? []).map((s) => ({ key: s.key ?? null, name: s.name ?? null }));
  const index = keys.findIndex((s) => s.key === key);
  return index < 0 ? null : {
    key, name: keys[index]!.name || key, index, count: keys.length,
    prev: index > 0 ? keys[index - 1]!.key : null, next: index < keys.length - 1 ? keys[index + 1]!.key : null,
  };
}

export function structureTarget({ entry, canvasId, frame, state, showing, read }: {
  entry: SelectionEntry | null; canvasId: string; frame: FrameNode; state: SiteState | null; showing: string | null; read?: SiteRead;
}): StructureTarget | null {
  if (!entry?.where || !offersStructure(frame, state, showing)) return null;
  const { owner, selection, where } = entry;
  if (owner.surface !== "canvas" || owner.canvasId !== canvasId || owner.frameId !== frame.id) return null;
  if (frame.makeId !== selection.makeId || state!.makeId !== selection.makeId || state!.rev !== selection.rev || selection.page !== showing) return null;
  const info = state!.pages.find((p) => p.path === showing);
  if (!info) return null;
  return {
    seq: entry.seq, makeId: selection.makeId, rev: selection.rev, page: selection.page, pageTitle: info.title || info.path,
    stashId: selection.stashId, tag: selection.tag, text: selection.text, shared: where.shared,
    section: where.shared || !where.section ? null : sectionOf(state!, showing!, where.section),
    removable: removableIn(read, selection.rev, selection.page, selection.stashId, where),
    legacy: isLegacySite(state!),
  };
}

export function canDo(t: StructureTarget, action: StructureAction): boolean {
  if (t.legacy) return false;
  if (action === "remove-element") return t.removable !== null;
  if (!t.section) return false;
  return action === "remove-section" ? t.section.count > 1 : action === "move-up" ? !!t.section.prev : !!t.section.next;
}

export function structureOps(t: StructureTarget, action: StructureAction): SiteWriteOp[] {
  if (action === "remove-element") return [{ op: "remove_element", page: t.page, stashId: t.stashId }];
  const s = t.section!;
  if (action === "remove-section") return [{ op: "remove_section", key: s.key }];
  return [{ op: "move", key: s.key, position: action === "move-up" ? { before: s.prev! } : { after: s.next! } }];
}

export function removeQuestion(t: StructureTarget, action: "remove-section" | "remove-element"): string {
  if (action === "remove-section") return `Remove the section “${t.section!.name}” from ${t.pageTitle}?`;
  const text = t.text.trim().replace(/\s+/g, " ");
  const kind = `the ${tagLabel(t.tag).replace(/ [1-6]$/, "").toLowerCase()}`;
  const what = text ? `${kind} “${text.length > 40 ? `${text.slice(0, 39)}…` : text}”` : kind;
  return t.removable === "header" || t.removable === "footer" ? `Remove ${what} from the ${t.removable} on every page?` : `Remove ${what} from ${t.pageTitle}?`;
}

export const sameTarget = (a: StructureTarget, b: StructureTarget | null, action: StructureAction): boolean =>
  !!b && a.seq === b.seq && a.makeId === b.makeId && a.rev === b.rev && a.page === b.page && a.stashId === b.stashId
  && a.shared === b.shared && (action !== "remove-element" || a.removable === b.removable) && a.legacy === b.legacy
  && a.section?.key === b.section?.key && a.section?.prev === b.section?.prev && a.section?.next === b.section?.next && a.section?.count === b.section?.count;
