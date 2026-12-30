import { getLibrary, type Store } from "@stash/data";
import type { Board, FontPick, StashItem } from "@stash/schema";
import { summaryFromItem } from "@/library/server/catalog";

export const ASSISTANT_API_VERSION = 1;
const cut = (s: string | null | undefined, max: number) => (typeof s === "string" ? s.slice(0, max) : null);
const HEX = /^#?[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
const hexes = (v: unknown[], max: number) =>
  v.map((x) => (typeof x === "string" ? x : typeof (x as { hex?: unknown })?.hex === "string" ? (x as { hex: string }).hex : null)).filter((x): x is string => !!x && HEX.test(x)).slice(0, max);

export interface AssistantRow {
  id: string; title: string; kind: string; source: string; sourceUrl: string | null; tags: string[];
  boards: { id: string; title: string }[]; colors: string[]; typefaces: string[];
  width: number | null; height: number | null; rightsBasis: string; href: string;
  /** Fonts only: what the font is for, so the best one for a job can be chosen. */
  font?: { score: number; roles: string[]; voice: string[]; bestFor: string[]; avoid: string[]; pairsWith: { id: string; family: string; role: string | null }[] };
}
const few = (list: readonly string[]) => list.slice(0, 6).map((t) => t.slice(0, 60));
const fontRow = (f: FontPick): NonNullable<AssistantRow["font"]> => ({
  score: f.score, roles: few(f.roles), voice: few(f.voice), bestFor: few(f.bestFor), avoid: few(f.avoid),
  pairsWith: f.pairsWith.filter((p) => p.itemId.length <= 200).slice(0, 3).map((p) => ({ id: p.itemId, family: p.family.slice(0, 80), role: p.role?.slice(0, 40) ?? null })),
});
export function assistantRow(item: StashItem, store: Store): AssistantRow {
  const lib = getLibrary(), s = lib.summary(item.id) ?? summaryFromItem(item), srcUrl = item.provenance.sourceUrl;
  const boards = [...new Set([...item.boards, ...store.boardsOfItem(item.id)])]
    .map((id) => { const t = lib.board(id)?.title ?? store.getBoard(id)?.title; return t === undefined ? null : { id, title: t.slice(0, 120) }; })
    .filter((b): b is { id: string; title: string } => b !== null).slice(0, 12);
  return {
    id: item.id, title: item.title.slice(0, 200), kind: item.kind, source: item.provenance.source.slice(0, 80),
    sourceUrl: srcUrl && srcUrl.length <= 2048 && /^https?:\/\//i.test(srcUrl) ? srcUrl : null,
    tags: item.tags.slice(0, 12).map((t) => t.slice(0, 60)), boards, colors: hexes(item.colors, 8),
    typefaces: s.typefaces.slice(0, 8).map((t) => t.slice(0, 80)), width: item.cover?.width ?? null, height: item.cover?.height ?? null,
    rightsBasis: item.rights.basis.slice(0, 40), href: `/i/${encodeURIComponent(item.id)}`,
    ...(s.font && { font: fontRow(s.font) }),
  };
}
export function assistantDetail(item: StashItem, store: Store) {
  const p = item.payload as Record<string, unknown>;
  const prompt = item.kind === "prompt" ? (p.placeholder === true ? null : cut(p.text as string, 2000)) : typeof p.prompt === "string" && p.prompt.length > 0 ? p.prompt.slice(0, 2000) : null;
  const swatches = item.kind === "palette" ? p.swatches : p.palette;
  return { ...assistantRow(item, store), summary: cut(item.summary, 300), note: cut(item.rights.note, 600) || null, prompt, palette: Array.isArray(swatches) ? hexes(swatches, 12) : [] };
}
/** `kind` smart: a user board filled by its rule, so nothing can be saved to it. */
export const assistantBoard = (b: Board) => ({ id: b.id, title: b.title.slice(0, 120), kind: b.kind === "smart" ? "smart" as const : b.origin, count: b.itemCount });
