import { addSavesWithChange, isStoreChangeEmpty, keepItem, removeSavesWithChange } from "@stash/data";
import { CreateSaveInputSchema, MADE_BOARD_ID, RemoveSavesInputSchema, SavedItemsQuerySchema } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, jsonRoute, notFound, scopedOptions, storeOf } from "@/lib/api-kit";
import { itemExists } from "@/library/server/catalog";
import { unavailableBoard } from "@/library/server/http";
import { agentRunIdOf, commitAgentChange, isAgentChangeRefused } from "../_agent-receipt";

const path = "/api/saves";
export const GET = apiRoute(path, "GET", (req) => {
  const params = new URL(req.url).searchParams, store = storeOf(req);
  if (params.has("itemIds")) {
    const parsed = SavedItemsQuerySchema.safeParse(params.getAll("itemIds"));
    if (!parsed.success) return badInput(parsed.error.issues);
    if (readAuthConfig().mode === "google" && parsed.data.some((id) => !itemExists(id, store))) return notFound();
    return Response.json({ saved: store.savedBoardsOf(parsed.data) });
  }
  const boardId = params.get("boardId");
  if (!boardId) return badInput("boardId is required");
  return store.getBoard(boardId) ? Response.json({ saves: store.listSaves(boardId) }) : notFound("unknown user board");
});
export const POST = jsonRoute(path, "POST", CreateSaveInputSchema, ({ boardId, itemIds, part }, req) => {
  if (boardId === MADE_BOARD_ID) return Response.json({ error: "the Made board fills itself: save a make from the canvas instead" }, { status: 409 });
  const store = storeOf(req);
  const invalid = () => {
    const board = store.getBoard(boardId);
    if (!board) return { board: null, res: unavailableBoard(boardId) };
    const missing = itemIds.filter((id) => !itemExists(id, store));
    if (missing.length) return { board, res: readAuthConfig().mode === "google" ? notFound() : notFound(`unknown item: ${missing.slice(0, 5).join(", ")}`) };
    return { board, res: null };
  };
  if (agentRunIdOf(req)) {
    // An agent run records the exact rows it created, in the same transaction, so undo removes those saves and
    // nothing else, and the saves never land without their change.
    try {
      return commitAgentChange(req, store, () => {
        const { board, res } = invalid();
        if (res || !board) return { res, change: null, title: "" };
        const { saves, created, change } = addSavesWithChange(store, boardId, itemIds, part ?? null);
        const createdIds = change.rows.saves.flatMap(row => row.after ? [row.after.id] : []);
        return { res: Response.json({ saves, created, createdIds }, { status: created ? 201 : 200 }), change: isStoreChangeEmpty(change) ? null : change, title: board.title };
      }, ({ change, title }) => {
        if (!change) return null;
        const n = change.rows.saves.length;
        return { change, label: `Saved ${n} item${n === 1 ? "" : "s"} to "${title}"` };
      }).res!;
    } catch (e) { if (isAgentChangeRefused(e)) return e.response(); throw e; }
  }
  return store.transaction(() => {
    const { board, res } = invalid();
    if (res || !board) return res!;
    const existing = new Set(store.listSaves(boardId).map(s => s.id));
    const saves = store.addSaves(boardId, itemIds, part ?? null);
    for (const id of itemIds) keepItem(store, id);
    const created = store.getBoard(boardId)!.itemCount > board.itemCount;
    const createdIds = [...new Set(saves.map(s => s.id).filter(id => !existing.has(id)))];
    return Response.json({ saves, created, createdIds }, { status: created ? 201 : 200 });
  });
});
export const DELETE = jsonRoute(path, "DELETE", RemoveSavesInputSchema, ({ saveIds }, req) => {
  const store = storeOf(req);
  if (agentRunIdOf(req)) {
    try {
      const { removed } = commitAgentChange(req, store, () => removeSavesWithChange(store, saveIds), ({ change }) => {
        const n = change.rows.saves.length;
        return isStoreChangeEmpty(change) ? null : { change, label: `Removed ${n} save${n === 1 ? "" : "s"}` };
      });
      return Response.json({ removed });
    } catch (e) { if (isAgentChangeRefused(e)) return e.response(); throw e; }
  }
  const removed = store.removeSaves(saveIds);
  return Response.json({ removed });
});
export const OPTIONS = scopedOptions(path);
