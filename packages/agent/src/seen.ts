import { getFrame, listItemNodes, root } from "@stash/doc";
import type { ToolContext } from "./tools";

/** Ids one not-viewed list names; the count is always exact. */
export const NOT_VIEWED_MAX = 24;

/** The longest item id get_selection and view_items carry: the /agent/view route and context.itemIds allow 200. */
export const ITEM_ID_MAX = 200;

/** An id the tools can name, look up and send to /agent/view: 1 to 200 characters of well-formed text. */
const readable = (id: string) => id.length > 0 && id.length <= ITEM_ID_MAX && !/[\uD800-\uDFFF]/u.test(id); // a lone surrogate; pairs match as one code point

/** Items this run has been shown, so a default view_items moves on. */
export function recordSeen(ctx: ToolContext, itemIds: Iterable<unknown>): void {
  const seen = (ctx.budget.seen ??= new Set());
  for (const id of itemIds) if (typeof id === "string") seen.add(id);
}

/** A generation placeholder carries its job's preallocated item id before the item exists (inspiration.ts canvasEntries). */
const finished = (n: { genStatus?: unknown }) => !n.genStatus || n.genStatus === "success";

/**
 * Everything the user selected, as item ids, deduped in this order: context.itemIds, the items behind selected item
 * nodes, tray picks (context.picks), and selected image or video layers inside a frame. Unfinished generation
 * placeholders are left out. get_selection, view_items, the not-viewed note and build_site all use this one list.
 */
export function selectionIds(ctx: ToolContext): string[] {
  return resolvedSelection(ctx).ids;
}

/**
 * One selection resolver shared by get_selection, view_items and build_site. The first tool that resolves the
 * selection freezes the ordered list for the run so every read and build_site agree on every selected id; page 0 of
 * get_selection passes refresh = true to refresh it.
 */
export function resolvedSelection(ctx: ToolContext, refresh = false): { ids: string[]; unreadable: number } {
  if (refresh || !ctx.budget.selection) ctx.budget.selection = selectionList(ctx);
  return ctx.budget.selection;
}

/** The selection as readable ids, and how many selected ids were left out as unreadable (too long or not valid text). */
export function selectionList(ctx: ToolContext): { ids: string[]; unreadable: number } {
  const c = ctx.config.context;
  const doc = ctx.canvas;
  const nodes: string[] = [];
  const layers: string[] = [];
  // A placeholder's preallocated id stays out even when another source (a tray pick) names it.
  const pending = new Set<string>();
  if (doc) {
    const items = new Map(listItemNodes(doc).map((n) => [n.id, n]));
    const art = root(doc, "artboards");
    for (const id of c.selectedNodeIds ?? []) {
      const n = items.get(id);
      if (n) {
        if (finished(n)) nodes.push(n.itemId);
        else pending.add(n.itemId);
        continue;
      }
      const j = (art.get(id) as { toJSON?(): Record<string, unknown> } | undefined)?.toJSON?.();
      if (j?.type === "layer" && typeof j.itemId === "string" && !finished(j)) pending.add(j.itemId);
      else if (j?.type === "layer" && typeof j.itemId === "string" && (j.mediaKind === "image" || j.mediaKind === "video") && typeof j.parentId === "string" && getFrame(doc, j.parentId))
        layers.push(j.itemId);
    }
    for (const n of items.values()) if (!finished(n)) pending.add(n.itemId);
  }
  // A pending duplicate must not hide a finished card or layer that is itself selected.
  for (const id of [...nodes, ...layers]) pending.delete(id);
  const all = [...new Set([...(c.itemIds ?? []), ...nodes, ...(c.picks ?? []).map((p) => p.itemId), ...layers])].filter((id) => !pending.has(id));
  const ids = all.filter(readable);
  return { ids, unreadable: all.length - ids.length };
}

/** Selected items a default view_items may take: not shown, not being shown by a call in flight, not already tried. */
export function viewable(ctx: ToolContext): string[] {
  const { viewing, tried } = ctx.budget;
  return notViewed(ctx).filter((id) => !viewing?.has(id) && !tried?.has(id));
}

/** Selected items this run has not viewed; none when the run has no view_items tool. */
export function notViewed(ctx: ToolContext): string[] {
  if (ctx.config.tools && !ctx.config.tools.has("view_items")) return [];
  const seen = ctx.budget.seen;
  return selectionIds(ctx).filter((id) => !seen?.has(id));
}

/** The not-viewed fields: an exact count, the first NOT_VIEWED_MAX whole ids, and what to do about them. */
export function notViewedFields(ctx: ToolContext, callsLeft: number): Record<string, unknown> {
  const ids = notViewed(ctx);
  const partial = Array.from(ctx.budget.partialMotion?.values() ?? []);
  const gaps = partial.length ? { partialMotion: partial } : {};
  const warning = partial.length ? " Report incomplete motion separately. See partialMotion for stills, windows and unexamined tails. Only a whole-clip scan clears an entry." : "";
  if (!ids.length) return partial.length ? { ...gaps, note: warning.trim() } : {};
  const n = ids.length;
  const listed = Math.min(n, NOT_VIEWED_MAX);
  const list = listed === n ? "notViewed lists them" : `notViewed lists the first ${listed}`;
  const open = viewable(ctx).length;
  const next =
    callsLeft <= 0
      ? "no view calls are left this run"
      : open > 0
        ? `view_items with no items shows the next ${Math.min(6, open)} (${callsLeft} view call${callsLeft === 1 ? "" : "s"} left this run)`
        : "view_items could not show the rest (see its skipped reasons)";
  const ask =
    listed === n
      ? "In your reply, name the ones you did not look at and why."
      : `In your reply, name the ${listed} listed in notViewed that you did not look at and why, and say that ${n - listed} more were not looked at.`;
  return { ...gaps, notViewedCount: n, notViewed: ids.slice(0, listed), note: `You have not looked at ${n} selected item${n === 1 ? "" : "s"} (${list}): ${next}. ${ask}${warning}` };
}
