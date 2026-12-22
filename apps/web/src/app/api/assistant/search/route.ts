import { ListItemsQuerySchema, REFERENCE_TYPES } from "@stash/schema";
import { badInput, notFound, scopedOptions } from "@/lib/api-kit";
import { agentSearch, findBoard, findItem, isRankedCursor, listItems, RankedCursorExpiredError, similarItems, SIMILAR_LIMIT_DEFAULT, type SearchMatch } from "@/library/server/catalog";
import { fold } from "@/library/server/filters";
import { firstParams } from "@/library/server/http";
import { resolveImageQuery } from "@/library/server/image-query";
import { assistantRoute } from "@/assistant-server/guard";
import { assistantRow, type AssistantRow } from "@/assistant-server/view";

export const dynamic = "force-dynamic";
const path = "/api/assistant/search";
const KEYS = new Set(["q", "kind", "board", "match", "limit", "cursor", "nearColor", "imageQueryId"]);
const HEX = /^#?([0-9a-f]{6})$/i, QUERY_HANDLE = /^iq_[0-9a-f]{48}$/;
const PLAIN = new Set(["colours close", "same board", "same kind", "same source"]);
const TYPES: ReadonlySet<string> = new Set(REFERENCE_TYPES);
const folded = (v: string) => fold(v).trim();
const lookup = (names: readonly string[]) => new Map(names.map((n) => [folded(n), n] as const));

function boundReasons(reasons: readonly string[], row: Pick<AssistantRow, "tags" | "typefaces">): string[] {
  const out: string[] = [];
  for (const r of reasons) {
    if (PLAIN.has(r)) out.push(r);
    else if (r.startsWith("tags: ")) {
      const own = lookup(row.tags), named = [...new Set(r.slice(6).split(", ").map((t) => own.get(folded(t))).filter((t): t is string => t !== undefined))];
      out.push(named.length ? `tags: ${named.join(", ")}` : "shared tags");
    } else if (r.startsWith("typeface: ")) {
      const name = lookup(row.typefaces).get(folded(r.slice(10)));
      out.push(name === undefined ? "shared typeface" : `typeface: ${name}`);
    } else if (r.startsWith("same type: ")) out.push(TYPES.has(r.slice(11)) ? r : "same type");
  }
  return out.slice(0, 8).map((s) => s.slice(0, 200));
}

const IDS_MAX = 50, idOk = (id: string) => id.length <= 200 && !/[\u0000-\u001f]/.test(id);
const toolOf = (req: Request) => { const p = new URL(req.url).searchParams; return p.has("similarTo") ? "more_like_this" : p.has("ids") ? "show_gallery" : "search_library"; };

export const GET = assistantRoute(path, "GET", "library:read", toolOf, ({ store }, req) => {
  const params = new URL(req.url).searchParams, raw = firstParams(params);
  const toRows = (list: { id: string }[]) => list.map((s) => findItem(s.id, store)).filter((i) => i !== null).map((i) => assistantRow(i, store));
  if (params.has("ids")) {
    // A known set of items in the order given (the gallery's show_gallery); unknown ids are listed, not guessed at.
    const other = [...params.keys()].find((k) => k !== "ids");
    if (other !== undefined) return badInput(`ids combines with nothing else; remove ${other === "" ? "the empty parameter name" : other}`);
    const ids = [...new Set((raw.ids ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
    if (!ids.length || ids.length > IDS_MAX || !ids.every(idOk)) return badInput(`ids must be 1 to ${IDS_MAX} item ids, comma separated`);
    const items = toRows(ids.map((id) => ({ id })));
    return Response.json({ total: items.length, items, unknown: ids.filter((id) => !items.some((r) => r.id === id)) });
  }
  if (params.has("similarTo")) {
    const other = [...params.keys()].find((k) => k !== "similarTo" && k !== "limit");
    if (other !== undefined) return badInput(`similarTo combines only with limit; remove ${other === "" ? "the empty parameter name" : other}`);
    if (raw.limit !== undefined && (!/^\d{1,2}$/.test(raw.limit) || Number(raw.limit) < 1 || Number(raw.limit) > 50)) return badInput("limit must be 1 to 50");
    const similar = similarItems(raw.similarTo ?? "", raw.limit === undefined ? SIMILAR_LIMIT_DEFAULT : Number(raw.limit), store);
    if (!similar) return notFound("unknown item; use an id from search_library");
    const items = toRows(similar.items);
    return Response.json({ total: items.length, items, reasons: Object.fromEntries(items.map((r) => [r.id, boundReasons(similar.reasons[r.id] ?? [], r)])) });
  }
  for (const k of params.keys()) if (!KEYS.has(k)) return badInput(`unknown parameter ${k}; use q, kind, board, match, limit, cursor, nearColor or imageQueryId`);
  if (raw.nearColor !== undefined && raw.imageQueryId !== undefined) return badInput("use nearColor or imageQueryId, not both");
  if (raw.nearColor !== undefined && !HEX.test(raw.nearColor)) return badInput("nearColor must be a hex colour like #3a6ea5");
  if (raw.imageQueryId !== undefined && !QUERY_HANDLE.test(raw.imageQueryId)) return badInput("imageQueryId must come from search_by_image");
  const extra = raw.nearColor !== undefined ? { nearColor: HEX.exec(raw.nearColor)![1]!.toLowerCase() } : raw.imageQueryId !== undefined ? { imageQueryId: raw.imageQueryId } : {};
  // Colour and image matches come from the ranked listing (closest first, its own cursors). agentSearch knows neither
  // filter: sending them there would pass off unfiltered rows as matches.
  const ranked = raw.nearColor !== undefined || raw.imageQueryId !== undefined;
  if (ranked && raw.match !== undefined) return badInput("match does not combine with nearColor or imageQueryId");
  if (raw.cursor !== undefined && !(ranked ? isRankedCursor(raw.cursor) : /^\d{1,9}$/.test(raw.cursor))) return badInput("cursor must be the nextCursor of the last page");
  if (raw.limit !== undefined && !/^\d{1,2}$/.test(raw.limit)) return badInput("limit must be 1 to 50");
  if (raw.match !== undefined && raw.match !== "all" && raw.match !== "any") return badInput("match must be all or any");
  const parsed = ListItemsQuerySchema.safeParse({ q: raw.q, kind: raw.kind, board: raw.board, cursor: raw.cursor, limit: raw.limit ?? "20", ...extra });
  if (!parsed.success) return badInput(parsed.error.issues);
  if ((parsed.data.limit ?? 20) > 50) return badInput("limit must be 1 to 50");
  if (parsed.data.board !== undefined && !findBoard(parsed.data.board, store)) return notFound("unknown board; call list_boards");
  if (ranked) {
    const image = raw.imageQueryId === undefined ? null : resolveImageQuery(store.scope, raw.imageQueryId);
    if (image && !image.ok) return image.res;
    try {
      const page = listItems(parsed.data, store, { image: image?.features });
      return Response.json({ total: page.total, match: "all", terms: [], nextCursor: page.nextCursor, items: toRows(page.items) });
    } catch (e) { if (e instanceof RankedCursorExpiredError) return Response.json({ error: e.message, code: e.code }, { status: e.status }); throw e; }
  }
  const found = agentSearch(parsed.data, store, raw.match as SearchMatch | undefined);
  return Response.json({ total: found.total, match: found.match, terms: found.terms, nextCursor: found.nextCursor, items: toRows(found.items) });
});
export const OPTIONS = scopedOptions(path);
