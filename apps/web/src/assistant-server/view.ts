/**
 * What an assistant may read (Spec 3A, D8): text and numbers only. Fields are copied one by one from an allowlist, so
 * a MediaRef, a /media/ URL, a file or store path, a poster or `remote` can never leave through these routes.
 */
import { getLibrary, type Store } from "@stash/data";
import type { Board, StashItem } from "@stash/schema";
import { summaryFromItem } from "@/library/server/catalog";

/** Bumped when the assistant routes change shape. */
export const ASSISTANT_API_VERSION = 1;

const cut = (s: string | null | undefined, max: number) => (typeof s === "string" ? s.slice(0, max) : null);
const HEX = /^#?[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
const hexes = (v: unknown[], max: number) =>
  v.map((x) => (typeof x === "string" ? x : typeof (x as { hex?: unknown })?.hex === "string" ? (x as { hex: string }).hex : null)).filter((x): x is string => !!x && HEX.test(x)).slice(0, max);
/** Only a web address is shown as the item's source; anything else (a file:, a data: or a path) is dropped. */
const webUrl = (s: string | null) => (s && s.length <= 2048 && /^https?:\/\//i.test(s) ? s : null);

export interface AssistantRow {
  id: string;
  title: string;
  kind: string;
  source: string;
  sourceUrl: string | null;
  tags: string[];
  boards: { id: string; title: string }[];
  colors: string[];
  typefaces: string[];
  width: number | null;
  height: number | null;
  rightsBasis: string;
  href: string;
}

function boardsOf(item: StashItem, store: Store): { id: string; title: string }[] {
  const lib = getLibrary();
  const ids = [...new Set([...item.boards, ...store.boardsOfItem(item.id)])];
  return ids
    .map((id) => {
      const title = lib.board(id)?.title ?? store.getBoard(id)?.title;
      return title === undefined ? null : { id, title: title.slice(0, 120) };
    })
    .filter((b): b is { id: string; title: string } => b !== null)
    .slice(0, 12);
}

export function assistantRow(item: StashItem, store: Store): AssistantRow {
  // A library row already has its summary (typefaces come from library.json); only a user item is summarised here.
  const s = getLibrary().summary(item.id) ?? summaryFromItem(item);
  return {
    id: item.id,
    title: item.title.slice(0, 200),
    kind: item.kind,
    source: item.provenance.source.slice(0, 80),
    sourceUrl: webUrl(item.provenance.sourceUrl),
    tags: item.tags.slice(0, 12).map((t) => t.slice(0, 60)),
    boards: boardsOf(item, store),
    colors: hexes(item.colors, 8),
    typefaces: s.typefaces.slice(0, 8).map((t) => t.slice(0, 80)),
    width: item.cover?.width ?? null,
    height: item.cover?.height ?? null,
    rightsBasis: item.rights.basis.slice(0, 40),
    href: `/i/${encodeURIComponent(item.id)}`,
  };
}

/** The prompt text an item carries, or null (placeholders are dropped). */
function promptOf(item: StashItem): string | null {
  const p = item.payload as Record<string, unknown>;
  if (item.kind === "prompt") return p.placeholder === true ? null : cut(p.text as string, 2000);
  return typeof p.prompt === "string" && p.prompt.length > 0 ? p.prompt.slice(0, 2000) : null;
}

function paletteOf(item: StashItem): string[] {
  const p = item.payload as Record<string, unknown>;
  const swatches = item.kind === "palette" ? p.swatches : p.palette;
  return Array.isArray(swatches) ? hexes(swatches, 12) : [];
}

export function assistantDetail(item: StashItem, store: Store) {
  return {
    ...assistantRow(item, store),
    summary: cut(item.summary, 300),
    note: cut(item.rights.note, 600) || null,
    prompt: promptOf(item),
    palette: paletteOf(item),
  };
}

export function assistantBoard(board: Board) {
  return { id: board.id, title: board.title.slice(0, 120), kind: board.origin, count: board.itemCount };
}
