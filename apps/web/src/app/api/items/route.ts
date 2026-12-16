import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/items: library summaries, user-store items and user-board saves. With `similarTo=<itemId>` (and at most
 * `limit`): related items, best first, plus `reasons` per id.
 * POST /api/items: create a user item (CreateItemInputSchema), optionally saved to a user board in the same request.
 */
import { CreateItemInputSchema, ListItemsQuerySchema, type ItemsPage } from "@stash/schema";
import { buildUserItem, getStore, uploadExists, uploadPathsOf } from "@stash/data";
import { agentSearch, listItems, findBoard, pillFilter, similarItems, suggestions, SIMILAR_LIMIT_DEFAULT, type SearchMatch } from "@/library/server/catalog";
import { uploadDimensions } from "@/library/server/crop";
import { uploadKindProblem } from "@/library/server/upload-kinds";
import { unavailableBoard, badInput, notFound, readJson, rejectForeignCaller, firstParams, guarded } from "@/library/server/http";

/** The only keys a similarTo request may carry (it is one item's neighbours, not a filtered listing). */
const SIMILAR_KEYS = new Set(["similarTo", "limit"]);

async function handleGET(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const params = new URL(req.url).searchParams;
  if (params.has("similarTo")) {
    const other = [...params.keys()].find((k) => !SIMILAR_KEYS.has(k));
    if (other !== undefined) return badInput(`similarTo combines only with limit; remove ${other || "(empty key)"}`);
  }
  if (params.getAll("type").length > 1) return badInput("type must be a single value");
  const raw = firstParams(params);
  if (raw.cursor !== undefined && (!/^-?\d+$/.test(raw.cursor) || !Number.isSafeInteger(Number(raw.cursor)))) {
    return badInput("cursor must be a safe integer offset (negative means zero); use pageInfo.nextCursor or omit it");
  }
  if (raw.colors !== undefined) {
    raw.colors = raw.colors.replace(/(^|,)#/g, "$1");
    if (!/^[a-f0-9]{6}(,[a-f0-9]{6}){0,4}$/i.test(raw.colors)) return badInput("colors must be 1 to 5 comma-separated six-digit hex values, e.g. F76B15");
  }
  const parsed = ListItemsQuerySchema.safeParse(raw);
  if (!parsed.success) return badInput(parsed.error.issues);
  const store = scopedStore(requestStoreScope(req));
  if (parsed.data.similarTo !== undefined) {
    const similar = similarItems(parsed.data.similarTo, parsed.data.limit ?? SIMILAR_LIMIT_DEFAULT, store);
    if (!similar) return notFound("unknown item");
    const body: ItemsPage & { reasons: Record<string, string[]> } = {
      items: similar.items,
      pageInfo: { nextCursor: null, total: similar.total },
      reasons: similar.reasons,
    };
    return Response.json(body);
  }
  const { board, tab, q } = parsed.data;
  if (board !== undefined && !findBoard(board, store)) return notFound("unknown board");
  if (tab && tab !== "all" && !pillFilter(tab, store)) return badInput("unknown tab; use all or a slug from GET /api/pills");
  if (raw.agent !== undefined || raw.match !== undefined) {
    // The chat agent's search (Spec 1A). The UI never sends these keys, so its listing below is unchanged.
    if (raw.agent !== "1") return badInput("agent must be 1");
    if (raw.match !== undefined && raw.match !== "all" && raw.match !== "any") return badInput("match must be all or any");
    const found = agentSearch(parsed.data, store, raw.match as SearchMatch | undefined);
    return Response.json({
      items: found.items.map((s) => ({ ...s, boardTitles: found.boardTitles[s.id] ?? [] })),
      pageInfo: { nextCursor: found.nextCursor, total: found.total },
      match: found.match,
      terms: found.terms,
    });
  }
  const page = listItems(parsed.data, store);
  const body: ItemsPage = { items: page.items, pageInfo: { nextCursor: page.nextCursor, total: page.total } };
  return Response.json({
    ...body,
    ...(q && /["'“”*]|(?:^|\s)-/.test(q) && { warnings: ["Search matches plain words, all required. Quotes, minus and stars are literal."] }),
    ...(q?.trim() && page.total === 0 && { suggestions: suggestions(parsed.data, store) }),
  });
}

async function handlePOST(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = CreateItemInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const input = parsed.data;
  const store = getStore(requestStoreScope(req));
  const boardId = input.boardId ?? null;
  if (boardId && !store.getBoard(boardId)) return unavailableBoard(boardId);

  // Uploads must have the type their slot shows (a video file only as a video item's media).
  const kindProblem = uploadKindProblem(input.kind, input.payload);
  if (kindProblem) return badInput(kindProblem);

  if (input.kind === "image" && input.payload.media.root === "store" &&
      (input.payload.width == null || input.payload.height == null) && uploadExists(input.payload.media.path, store)) {
    const size = await uploadDimensions(store, input.payload.media.path, req.signal);
    if (size) {
      input.payload.width ??= size.width;
      input.payload.height ??= size.height;
    }
    // A board or upload can disappear during the probe. Recheck both before writing.
    if (boardId && !store.getBoard(boardId)) return unavailableBoard(boardId);
  }
  const item = buildUserItem(input);
  const missing = uploadPathsOf(item).filter((p) => !uploadExists(p,store));
  if (missing.length) return readAuthConfig().mode === "google" ? notFound() : badInput(`unknown upload: ${missing.join(", ")}`);

  store.putItem(item);
  const saves = boardId ? store.addSaves(boardId, [item.id]).map((s) => ({ id: s.id, boardId: s.boardId })) : [];
  return Response.json({ item, saves }, { status: 201 });
}

const GET = guarded(handleGET);
const POST = guarded(handlePOST);

const scopedGET = scopedRoute("/api/items", "GET", GET);
export { scopedGET as GET };

const scopedPOST = scopedRoute("/api/items", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/items");
