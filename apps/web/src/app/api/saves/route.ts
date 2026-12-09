import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/** GET|POST|DELETE /api/saves (owner: A). Saves target user boards only; library boards are read-only. */
import { CreateSaveInputSchema, MADE_BOARD_ID, RemoveSavesInputSchema, SavedItemsQuerySchema } from "@stash/schema";
import { getStore } from "@stash/data";
import { itemExists } from "@/library/server/catalog";
import { badInput, notFound, readJson, rejectForeignCaller, guarded } from "@/library/server/http";

/**
 * GET /api/saves?boardId= -> { saves } in board order (the client needs save ids to move and remove).
 * GET /api/saves?itemIds=a&itemIds=b -> { saved } (SavedItemsResponseSchema): the boards that hold each item, so
 * result cards show Saved after a reload. One parameter per id (an id may hold a comma).
 */
async function handleGET(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const params = new URL(req.url).searchParams;
  if (params.has("itemIds")) {
    const parsed = SavedItemsQuerySchema.safeParse(params.getAll("itemIds"));
    if (!parsed.success) return badInput(parsed.error.issues);
    const store=getStore(requestStoreScope(req));
    if (readAuthConfig().mode === "google" && parsed.data.some(id=>!itemExists(id,store))) return notFound();
    return Response.json({ saved: store.savedBoardsOf(parsed.data) });
  }
  const boardId = params.get("boardId");
  if (!boardId) return badInput("boardId is required");
  const store = getStore(requestStoreScope(req));
  if (!store.getBoard(boardId)) return notFound("unknown user board");
  return Response.json({ saves: store.listSaves(boardId) });
}

/** One request carries everything (PRIOR-SAVEE rule 3). */
async function handlePOST(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = CreateSaveInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  if (parsed.data.boardId === MADE_BOARD_ID) {
    return Response.json({ error: "the Made board fills itself: save a make from the canvas instead" }, { status: 409 });
  }
  const store = getStore(requestStoreScope(req));
  if (!store.getBoard(parsed.data.boardId)) return notFound("unknown user board");
  const missing = parsed.data.itemIds.filter((id) => !itemExists(id, scopedStore(requestStoreScope(req))));
  if (missing.length) return readAuthConfig().mode === "google" ? notFound() : notFound(`unknown item: ${missing.slice(0, 5).join(", ")}`);
  return Response.json({ saves: store.addSaves(parsed.data.boardId, parsed.data.itemIds, parsed.data.part ?? null) }, { status: 201 });
}

async function handleDELETE(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = RemoveSavesInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  return Response.json({ removed: getStore(requestStoreScope(req)).removeSaves(parsed.data.saveIds) });
}

const GET = guarded(handleGET);
const POST = guarded(handlePOST);
const DELETE = guarded(handleDELETE);

const scopedGET = scopedRoute("/api/saves", "GET", GET);
export { scopedGET as GET };

const scopedPOST = scopedRoute("/api/saves", "POST", POST);
export { scopedPOST as POST };

const scopedDELETE = scopedRoute("/api/saves", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/saves");
