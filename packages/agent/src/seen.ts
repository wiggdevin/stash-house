import { getFrame, listFrames, listItemNodes, root } from "@stash/doc";
import type { ToolContext } from "./tools";

const NOT_VIEWED_MAX = 24;
const ITEM_ID_MAX = 200;
const readable = (id: string) => id.length > 0 && id.length <= ITEM_ID_MAX && !/[\uD800-\uDFFF]/u.test(id);
const finished = (n: { genStatus?: unknown }) => !n.genStatus || n.genStatus === "success";

/** Every hint to look again goes through here, so none is given when no look of its kind is left. */
export const ifLookLeft = (left: number, again: string, none = ""): string => (left > 0 ? again : none);

export function recordSeen(ctx: ToolContext, itemIds: Iterable<unknown>): void {
  const seen = (ctx.budget.seen ??= new Set());
  for (const id of itemIds) if (typeof id === "string") seen.add(id);
}

export function resolvedSelection(ctx: ToolContext, refresh = false): { ids: string[]; unreadable: number } {
  if (refresh || !ctx.budget.selection) {
    const c = ctx.config.context, doc = ctx.canvas, nodes: string[] = [], layers: string[] = [], pending = new Set<string>();
    if (doc) {
      const items = new Map(listItemNodes(doc).map((n) => [n.id, n])), art = root(doc, "artboards");
      for (const id of c.selectedNodeIds ?? []) {
        const n = items.get(id);
        if (n) { if (finished(n)) nodes.push(n.itemId); else pending.add(n.itemId); continue; }
        const j = (art.get(id) as { toJSON?(): Record<string, unknown> } | undefined)?.toJSON?.();
        if (j?.type === "layer" && typeof j.itemId === "string" && !finished(j)) pending.add(j.itemId);
        else if (j?.type === "layer" && typeof j.itemId === "string" && (j.mediaKind === "image" || j.mediaKind === "video") && typeof j.parentId === "string" && getFrame(doc, j.parentId)) layers.push(j.itemId);
      }
      for (const n of items.values()) if (!finished(n)) pending.add(n.itemId);
    }
    for (const id of [...nodes, ...layers]) pending.delete(id);
    const all = [...new Set([...(c.itemIds ?? []), ...nodes, ...(c.picks ?? []).map((p) => p.itemId), ...layers])].filter((id) => !pending.has(id));
    const ids = all.filter(readable);
    ctx.budget.selection = { ids, unreadable: all.length - ids.length };
  }
  return ctx.budget.selection;
}

/** Whether the message came with no selection at all: a selected frame, or a picture still being made, is one. */
export const nothingSelected = ({ config: { context: c } }: ToolContext): boolean => !c.selectedNodeIds?.length && !c.itemIds?.length && !c.picks?.length;

/** The finished items on the canvas, frame pictures and films included: what a selection of everything would resolve to. */
export function canvasItemIds(doc: NonNullable<ToolContext["canvas"]>): Set<string> {
  const ids = new Set(listItemNodes(doc).filter(finished).map((n) => n.itemId)), frames = new Set(listFrames(doc).map((f) => f.id));
  // One pass over the layers: asking each frame for its own reads the whole canvas once per frame.
  root(doc, "artboards").forEach((v) => {
    const n = (v as { toJSON?(): Record<string, unknown> }).toJSON?.();
    if (n?.type === "layer" && typeof n.itemId === "string" && (n.mediaKind === "image" || n.mediaKind === "video") && finished(n) && typeof n.parentId === "string" && frames.has(n.parentId)) ids.add(n.itemId);
  });
  return ids;
}

/** Adds what has become readable since, at the end: get_selection pages through this list by offset, so nothing in it moves. */
export function addFinished(ctx: ToolContext): void {
  const { ids } = resolvedSelection(ctx), now = resolvedSelection(ctx, true);
  now.ids = [...new Set([...ids, ...now.ids])];
}

export const notViewed = (ctx: ToolContext): string[] =>
  ctx.config.tools && !ctx.config.tools.has("view_items") ? [] : resolvedSelection(ctx).ids.filter((id) => !ctx.budget.seen?.has(id));

export const viewable = (ctx: ToolContext): string[] =>
  notViewed(ctx).filter((id) => !ctx.budget.viewing?.has(id) && !ctx.budget.tried?.has(id));

export function notViewedFields(ctx: ToolContext, callsLeft: number): Record<string, unknown> {
  const ids = notViewed(ctx), partial = Array.from(ctx.budget.partialMotion?.values() ?? []);
  const gaps = partial.length ? { partialMotion: partial } : {};
  const warning = partial.length ? " Report incomplete motion separately. See partialMotion for stills, windows and unexamined tails." + ifLookLeft(callsLeft, " Only a whole-clip scan clears an entry.") : "";
  if (!ids.length) return partial.length ? { ...gaps, note: warning.trim() } : {};
  const n = ids.length, listed = Math.min(n, NOT_VIEWED_MAX), open = viewable(ctx).length;
  const list = listed === n ? "notViewed lists them" : `notViewed lists the first ${listed}`;
  const next = ifLookLeft(callsLeft, open > 0 ? `view_items with no items shows the next ${Math.min(6, open)} (${callsLeft} view call${callsLeft === 1 ? "" : "s"} left this run)` : "view_items could not show the rest (see its skipped reasons)", "no view calls are left this run");
  const ask = listed === n ? "In your reply, name the ones you did not look at and why." : `In your reply, name the ${listed} listed in notViewed that you did not look at and why, and say that ${n - listed} more were not looked at.`;
  return { ...gaps, notViewedCount: n, notViewed: ids.slice(0, listed), note: `You have not looked at ${n} selected item${n === 1 ? "" : "s"} (${list}): ${next}. ${ask}${warning}` };
}
