import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** GET /api/assistant/search?q&kind&board&match&limit(≤50)&cursor → `{total, match, terms, nextCursor, items}`.
 * The chat agent's search (catalog.agentSearch), rows reduced to the assistant allowlist (view.ts).
 * GET /api/assistant/search?similarTo=<itemId>&limit(1–50) → `{total, items, reasons}` (Spec 3B2a, `more_like_this`):
 * the app's "more like this" (catalog.similarItems), best first, the same rows plus the short reasons per id. */
import { ListItemsQuerySchema, REFERENCE_TYPES } from "@stash/schema";
import { agentSearch, findBoard, findItem, similarItems, SIMILAR_LIMIT_DEFAULT, type SearchMatch } from "@/library/server/catalog";
import { fold } from "@/library/server/filters";
import { badInput, firstParams, guarded, notFound } from "@/library/server/http";
import { withAssistant } from "@/assistant-server/guard";
import { assistantRow, type AssistantRow } from "@/assistant-server/view";
import type { Store } from "@stash/data";

export const dynamic = "force-dynamic";
const KEYS = new Set(["q", "kind", "board", "match", "limit", "cursor"]);
/** The only keys a similarTo request may carry (same rule as GET /api/items). */
const SIMILAR_KEYS = new Set(["similarTo", "limit"]);

const PLAIN_REASONS = new Set(["colours close", "same board", "same kind", "same source"]);
const TYPES: ReadonlySet<string> = new Set(REFERENCE_TYPES);
const folded = (v: string) => fold(v).trim();

/**
 * One row's reasons, bounded by what the row itself shows (Spec 3B2a fix 1): a tag or typeface is named only when it
 * is in the row's own (cut) `tags` or `typefaces`, in the row's spelling; a type only when it is one of
 * REFERENCE_TYPES. Fixed phrases pass; any other form is dropped, so new free text never passes by default.
 * At most 8 reasons of at most 200 characters.
 */
function boundReasons(reasons: readonly string[], row: Pick<AssistantRow, "tags" | "typefaces">): string[] {
  const visible = (names: readonly string[]) => new Map(names.map((n) => [folded(n), n] as const));
  const out: string[] = [];
  for (const r of reasons) {
    if (PLAIN_REASONS.has(r)) out.push(r);
    else if (r.startsWith("tags: ")) {
      const own = visible(row.tags);
      const named = [...new Set(r.slice(6).split(", ").map((t) => own.get(folded(t))).filter((t): t is string => t !== undefined))];
      out.push(named.length ? `tags: ${named.join(", ")}` : "shared tags");
    } else if (r.startsWith("typeface: ")) {
      const name = visible(row.typefaces).get(folded(r.slice(10)));
      out.push(name === undefined ? "shared typeface" : `typeface: ${name}`);
    } else if (r.startsWith("same type: ")) {
      const type = r.slice(11);
      out.push(TYPES.has(type) ? `same type: ${type}` : "same type");
    }
  }
  return out.slice(0, 8).map((s) => s.slice(0, 200));
}

function moreLikeThis(params: URLSearchParams, store: Store): Response {
  const other = [...params.keys()].find((k) => !SIMILAR_KEYS.has(k));
  if (other !== undefined) return badInput(`similarTo combines only with limit; remove ${other === "" ? "the empty parameter name" : other}`);
  const raw = firstParams(params);
  if (raw.limit !== undefined && (!/^\d{1,2}$/.test(raw.limit) || Number(raw.limit) < 1 || Number(raw.limit) > 50)) return badInput("limit must be 1 to 50");
  const similar = similarItems(raw.similarTo ?? "", raw.limit === undefined ? SIMILAR_LIMIT_DEFAULT : Number(raw.limit), store);
  if (!similar) return notFound("unknown item; use an id from search_library");
  const items = similar.items.map((s) => findItem(s.id, store)).filter((i) => i !== null).map((i) => assistantRow(i, store));
  const reasons = Object.fromEntries(items.map((r) => [r.id, boundReasons(similar.reasons[r.id] ?? [], r)]));
  return Response.json({ total: items.length, items, reasons });
}

async function handleGET(req: Request) {
  const params = new URL(req.url).searchParams;
  const similar = params.has("similarTo");
  return withAssistant(req, "library:read", similar ? "more_like_this" : "search_library", ({ store }) => {
    if (similar) return moreLikeThis(params, store);
    for (const k of params.keys()) if (!KEYS.has(k)) return badInput(`unknown parameter ${k}; use q, kind, board, match, limit or cursor`);
    const raw = firstParams(params);
    if (raw.cursor !== undefined && !/^\d{1,9}$/.test(raw.cursor)) return badInput("cursor must be the nextCursor of the last page");
    if (raw.limit !== undefined && !/^\d{1,2}$/.test(raw.limit)) return badInput("limit must be 1 to 50");
    if (raw.match !== undefined && raw.match !== "all" && raw.match !== "any") return badInput("match must be all or any");
    const parsed = ListItemsQuerySchema.safeParse({ q: raw.q, kind: raw.kind, board: raw.board, cursor: raw.cursor, limit: raw.limit ?? "20" });
    if (!parsed.success) return badInput(parsed.error.issues);
    if ((parsed.data.limit ?? 20) > 50) return badInput("limit must be 1 to 50");
    if (parsed.data.board !== undefined && !findBoard(parsed.data.board, store)) return notFound("unknown board; call list_boards");
    const found = agentSearch(parsed.data, store, raw.match as SearchMatch | undefined);
    const items = found.items.map((s) => findItem(s.id, store)).filter((i) => i !== null).map((i) => assistantRow(i, store));
    return Response.json({ total: found.total, match: found.match, terms: found.terms, nextCursor: found.nextCursor, items });
  });
}

const GET = guarded(handleGET);
const scopedGET = scopedRoute("/api/assistant/search", "GET", GET);
export { scopedGET as GET };
export const OPTIONS = scopedOptions("/api/assistant/search");
