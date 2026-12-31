import { CreateItemInputSchema, ListItemsQuerySchema, type ItemsPage, type StoreAgentChange } from "@stash/schema";
import { buildUserItem, createItemWithChange, isItemExistsError, uploadExists, uploadPathsOf } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, jsonRoute, notFound, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentSearch, findBoard, isRankedCursor, listItems, pillFilter, RankedCursorExpiredError, similarItems, suggestions, SIMILAR_LIMIT_DEFAULT, type SearchMatch } from "@/library/server/catalog";
import type { ImageFeatures } from "@/insights-server/query";
import { uploadDimensions } from "@/library/server/crop";
import { uploadKindProblem } from "@/library/server/upload-kinds";
import { firstParams, unavailableBoard } from "@/library/server/http";
import { resolveImageQuery } from "@/library/server/image-query";
import { agentRunIdOf, agentWrite, isAgentChangeRefused } from "../_agent-receipt";

const path = "/api/items";
const SIMILAR_KEYS = new Set(["similarTo", "limit", "work"]);

export const GET = apiRoute(path, "GET", (req) => {
  const params = new URL(req.url).searchParams;
  if (params.has("similarTo")) {
    const other = [...params.keys()].find((k) => !SIMILAR_KEYS.has(k));
    if (other !== undefined) return badInput(`similarTo combines only with limit and work; remove ${other || "(empty key)"}`);
  }
  if (params.getAll("type").length > 1) return badInput("type must be a single value");
  const raw = firstParams(params);
  // Ranked listings (nearColor, imageQueryId) answer an opaque `r1.` cursor for their later pages (catalog.ts).
  const ranked = raw.nearColor !== undefined || raw.imageQueryId !== undefined;
  if (raw.cursor !== undefined && !(ranked && isRankedCursor(raw.cursor)) && (!/^-?\d+$/.test(raw.cursor) || !Number.isSafeInteger(Number(raw.cursor)))) {
    return badInput("cursor must be a pageInfo.nextCursor from this listing, or a safe integer offset (negative means zero); omit it for the first page");
  }
  if (raw.colors !== undefined) {
    raw.colors = raw.colors.replace(/(^|,)#/g, "$1");
    if (!/^[a-f0-9]{6}(,[a-f0-9]{6}){0,4}$/i.test(raw.colors)) return badInput("colors must be 1 to 5 comma-separated six-digit hex values, e.g. F76B15");
  }
  const parsed = ListItemsQuerySchema.safeParse(raw);
  if (!parsed.success) return badInput(parsed.error.issues);
  const store = storeOf(req);
  if (parsed.data.similarTo !== undefined) {
    const similar = similarItems(parsed.data.similarTo, parsed.data.limit ?? SIMILAR_LIMIT_DEFAULT, store, { hideOwnWork: parsed.data.work === "hide" });
    return similar ? Response.json({ items: similar.items, pageInfo: { nextCursor: null, total: similar.total }, reasons: similar.reasons } satisfies ItemsPage & { reasons: Record<string, string[]> }) : notFound("unknown item");
  }
  const { board, tab, q, nearColor, imageQueryId } = parsed.data;
  if (nearColor !== undefined && imageQueryId !== undefined) return badInput("nearColor and imageQueryId each set the order; use one");
  if ((nearColor !== undefined || imageQueryId !== undefined) && (raw.agent !== undefined || raw.match !== undefined)) return badInput("agent search does not combine with nearColor or imageQueryId");
  if (board !== undefined && !findBoard(board, store)) return notFound("unknown board");
  if (tab && tab !== "all" && !pillFilter(tab, store)) return badInput("unknown tab; use all or a slug from GET /api/pills");
  let image: ImageFeatures | undefined;
  if (imageQueryId !== undefined) {
    const resolved = resolveImageQuery(store.scope, imageQueryId);
    if (!resolved.ok) return resolved.res;
    image = resolved.features;
  }
  if (raw.agent !== undefined || raw.match !== undefined) {
    if (raw.agent !== "1") return badInput("agent must be 1");
    if (raw.match !== undefined && raw.match !== "all" && raw.match !== "any") return badInput("match must be all or any");
    const found = agentSearch(parsed.data, store, raw.match as SearchMatch | undefined);
    return Response.json({ items: found.items.map((s) => ({ ...s, boardTitles: found.boardTitles[s.id] ?? [] })), pageInfo: { nextCursor: found.nextCursor, total: found.total }, match: found.match, terms: found.terms });
  }
  let page: ReturnType<typeof listItems>;
  try { page = listItems(parsed.data, store, { image }); }
  catch (e) { if (e instanceof RankedCursorExpiredError) return Response.json({ error: e.message, code: e.code }, { status: e.status }); throw e; }
  return Response.json({
    items: page.items, pageInfo: { nextCursor: page.nextCursor, total: page.total },
    ...(q && /["'“”*]|(?:^|\s)-/.test(q) && { warnings: ["Search matches plain words, all required. Quotes, minus and stars are literal."] }),
    ...(q?.trim() && page.total === 0 && { suggestions: suggestions(parsed.data, store) }),
  });
});

export const POST = jsonRoute(path, "POST", CreateItemInputSchema, async (input, req) => {
  const store = storeOf(req), boardId = input.boardId ?? null;
  if (boardId && !store.getBoard(boardId)) return unavailableBoard(boardId);
  const kindProblem = uploadKindProblem(input.kind, input.payload);
  if (kindProblem) return badInput(kindProblem);
  if (input.kind === "image" && input.payload.media.root === "store" && (input.payload.width == null || input.payload.height == null) && uploadExists(input.payload.media.path, store)) {
    const size = await uploadDimensions(store, input.payload.media.path, req.signal);
    if (size) { input.payload.width ??= size.width; input.payload.height ??= size.height; }
    if (boardId && !store.getBoard(boardId)) return unavailableBoard(boardId);
  }
  const item = buildUserItem(input);
  try {
    // The checks run again inside the write, after the await above; an agent's write commits only with its change.
    const agent = agentRunIdOf(req) !== null;
    return agentWrite(req, store, (): { res: Response; change: StoreAgentChange | null } => {
      if (boardId && !store.getBoard(boardId)) return { res: unavailableBoard(boardId), change: null };
      const missing = uploadPathsOf(item).filter((p) => !uploadExists(p, store));
      if (missing.length) return { res: readAuthConfig().mode === "google" ? notFound() : badInput(`unknown upload: ${missing.join(", ")}`), change: null };
      // A run's create records the exact item and save rows it wrote (a typed create_item), so its undo refuses when
      // a person edited the item or pointed anything new at it since, instead of deleting their work.
      if (agent) {
        const made = createItemWithChange(store, item, boardId ?? undefined);
        return { res: Response.json({ item, saves: made.saves.map((s) => ({ id: s.id, boardId: s.boardId })) }, { status: 201 }), change: made.change };
      }
      // One transaction: a board that refuses the save (a smart board) leaves no item behind.
      const saves = store.transaction(() => {
        store.putItem(item);
        return boardId ? store.addSaves(boardId, [item.id]).map((s) => ({ id: s.id, boardId: s.boardId })) : [];
      });
      return { res: Response.json({ item, saves }, { status: 201 }), change: null };
    }, ({ change }) => (change ? { change, label: `Created item "${item.title}"` } : null)).res;
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    if (isItemExistsError(e)) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
