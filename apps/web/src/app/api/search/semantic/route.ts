import { ListItemsQuerySchema, SemanticSearchResponseSchema } from "@stash/schema";
import { apiRoute, badInput, notFound, scopedOptions, storeOf } from "@/lib/api-kit";
import { ModelUnavailableError } from "@/insights-server/ollama";
import { findBoard, isRankedCursor, pillFilter, RankedCursorExpiredError, semanticSearch } from "@/library/server/catalog";
import { firstParams } from "@/library/server/http";

export const dynamic = "force-dynamic";
const path = "/api/search/semantic";
const REFUSED = ["similarTo", "nearColor", "imageQueryId", "agent", "match"];

/**
 * GET /api/search/semantic?q=…[&filters as /api/items][&cursor&limit]: the "by meaning" group shown beside the word
 * results. Never contains a word match. 503 `{code:"model_unavailable"}` when the local model is down (the word
 * results are unaffected); `coverage` says how much of the scope is analysed yet.
 */
export const GET = apiRoute(path, "GET", async (req) => {
  const params = new URL(req.url).searchParams;
  const refused = REFUSED.find((k) => params.has(k));
  if (refused) return badInput(`${refused} does not apply to meaning search`);
  if (params.getAll("type").length > 1) return badInput("type must be a single value");
  const raw = firstParams(params);
  if (raw.cursor !== undefined && !isRankedCursor(raw.cursor) && !/^\d+$/.test(raw.cursor)) return badInput("cursor must be a pageInfo.nextCursor from this search, or a non-negative integer offset; omit it for the first page");
  if (raw.colors !== undefined) {
    raw.colors = raw.colors.replace(/(^|,)#/g, "$1");
    if (!/^[a-f0-9]{6}(,[a-f0-9]{6}){0,4}$/i.test(raw.colors)) return badInput("colors must be 1 to 5 comma-separated six-digit hex values, e.g. F76B15");
  }
  const parsed = ListItemsQuerySchema.safeParse(raw);
  if (!parsed.success) return badInput(parsed.error.issues);
  const q = parsed.data.q?.trim();
  if (!q) return badInput("q is required");
  const store = storeOf(req), { board, tab } = parsed.data;
  if (board !== undefined && !findBoard(board, store)) return notFound("unknown board");
  if (tab && tab !== "all" && !pillFilter(tab, store)) return badInput("unknown tab; use all or a slug from GET /api/pills");
  try {
    const page = await semanticSearch({ ...parsed.data, q }, store, req.signal);
    return Response.json(SemanticSearchResponseSchema.parse({ group: "semantic", items: page.items, pageInfo: { nextCursor: page.nextCursor, total: page.total }, coverage: page.coverage }), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof RankedCursorExpiredError) return Response.json({ error: e.message, code: e.code }, { status: e.status, headers: { "cache-control": "no-store" } });
    if (e instanceof ModelUnavailableError) return Response.json({ error: "Search by meaning needs the local model, which is not running.", code: "model_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
