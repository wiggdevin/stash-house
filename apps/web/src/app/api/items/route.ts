import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/items: library summaries, user-store items and user-board saves.
 * POST /api/items: create a user item (CreateItemInputSchema), optionally saved to a user board in the same request.
 */
import { CreateItemInputSchema, ListItemsQuerySchema, type ItemsPage } from "@stash/schema";
import { buildUserItem, getStore, uploadExists, uploadPathsOf } from "@stash/data";
import { listItems, findBoard } from "@/library/server/catalog";
import { uploadKindProblem } from "@/library/server/upload-kinds";
import { containsStoreMedia, badInput, notFound, readJson, rejectForeignCaller, firstParams, guarded } from "@/library/server/http";

async function handleGET(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = ListItemsQuerySchema.safeParse(firstParams(new URL(req.url).searchParams));
  if (!parsed.success) return badInput(parsed.error.issues);
  if (readAuthConfig().mode === "google" && parsed.data.board && !findBoard(parsed.data.board,scopedStore(requestStoreScope(req)))) return notFound();
  const page = listItems(parsed.data, scopedStore(requestStoreScope(req)));
  const body: ItemsPage = { items: page.items, pageInfo: { nextCursor: page.nextCursor, total: page.total } };
  return Response.json(body);
}

async function handlePOST(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = CreateItemInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const input = parsed.data;
  const store = getStore(requestStoreScope(req));
  const boardId = input.boardId ?? null;
  if (boardId && !store.getBoard(boardId)) return notFound("unknown user board");

  // Uploads must have the type their slot shows (a video file only as a video item's media).
  const kindProblem = uploadKindProblem(input.kind, input.payload);
  if (kindProblem) return badInput(kindProblem);

  const item = buildUserItem(input);
  if (readAuthConfig().mode === "google" && containsStoreMedia(item)) return Response.json({error:"forbidden"},{status:403});
  const missing = uploadPathsOf(item).filter((p) => !uploadExists(p));
  if (missing.length) return badInput(`unknown upload: ${missing.join(", ")}`);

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
