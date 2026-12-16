import type { HoverDestination } from "./hover-logic.ts";

export type BoardChoice = NonNullable<HoverDestination>;
export const ROW_LIMIT = 8;

/** The API orders by last change. Put explicit Saver choices ahead of that order. */
export function orderBoards(boards: BoardChoice[], recent: string[]) {
  const remaining = new Map(boards.map(({ id, title }) => [id, { id, title }]));
  const first: BoardChoice[] = [];
  for (const id of recent) {
    const board = remaining.get(id);
    if (board) first.push(board);
    remaining.delete(id);
  }
  return [...first, ...remaining.values()];
}

export function boardRows(boards: BoardChoice[], query: string) {
  const q = query.trim().toLowerCase();
  return boards.filter(b => b.title.toLowerCase().includes(q)).slice(0, ROW_LIMIT);
}

export function nextRow(key: string, index: number, count: number, hasSearch = false) {
  if (!count) return -1;
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp" && index === 0 && hasSearch) return -1;
  if (key === "ArrowUp") return index <= 0 ? count - 1 : index - 1;
  return index;
}

/** Prefer the clear space above a low tile. Keep the list scrollable on short screens. */
export function menuPosition(anchor: Pick<DOMRect, "left" | "right" | "top" | "bottom">, vw: number, vh: number, height: number, media?: Pick<DOMRect, "bottom" | "left" | "right">) {
  // Keep the media's bottom control strip clear. Use a side gutter on short tiles.
  let below = vh - anchor.bottom - 12;
  if (media && anchor.bottom < media.bottom) {
    const clear = media.bottom - anchor.bottom - 64;
    if (clear < height && anchor.top - 12 < height) {
      const left = Math.min(anchor.left - 42, media.left) - 246;
      const right = Math.max(media.right, anchor.right + 36) + 6;
      if (left >= 6 || right + 246 <= vw) {
        return { x: left >= 6 ? left : right, y: Math.max(6, Math.min(anchor.top, vh - height - 6)), maxHeight: vh - 12 };
      }
    }
    if (clear >= 100) below = Math.min(below, clear);
  }
  const above = anchor.top - 12;
  const up = below < height && above > below;
  const maxHeight = Math.max(0, up ? above : below);
  const x = Math.max(6, Math.min(anchor.left, vw - 246));
  const y = up ? anchor.top - 6 - Math.min(height, maxHeight) : anchor.bottom + 6;
  return { x, y, maxHeight };
}
