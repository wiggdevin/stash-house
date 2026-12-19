import { CreateSaveInputSchema, MADE_BOARD_ID, RemoveSavesInputSchema, SavedItemsQuerySchema, type Save } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, jsonRoute, notFound, scopedOptions, storeOf } from "@/lib/api-kit";
import { itemExists } from "@/library/server/catalog";
import { unavailableBoard } from "@/library/server/http";
import { agentRunIdOf, recordAgentChange } from "../_agent-receipt";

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
  const runId = agentRunIdOf(req);
  return store.transaction(() => {
    const board = store.getBoard(boardId);
    if (!board) return unavailableBoard(boardId);
    const missing = itemIds.filter((id) => !itemExists(id, store));
    if (missing.length) return readAuthConfig().mode === "google" ? notFound() : notFound(`unknown item: ${missing.slice(0, 5).join(", ")}`);
    const existingIds = runId ? new Set(store.listSaves(boardId).map((s) => s.id)) : null;
    const saves = store.addSaves(boardId, itemIds, part ?? null);
    const created = store.getBoard(boardId)!.itemCount > board.itemCount;
    if (runId && existingIds) {
      const addedIds = saves.filter((s) => !existingIds.has(s.id)).map((s) => s.id);
      if (addedIds.length > 0) {
        recordAgentChange(
          req,
          { action: "add_saves", boardId, saveIds: addedIds },
          `Saved ${addedIds.length} item${addedIds.length === 1 ? "" : "s"} to "${board.title}"`,
        );
      }
    }
    return Response.json({ saves, created }, { status: created ? 201 : 200 });
  });
});
export const DELETE = jsonRoute(path, "DELETE", RemoveSavesInputSchema, ({ saveIds }, req) => {
  const store = storeOf(req);
  const runId = agentRunIdOf(req);
  const beforeSaves = runId
    ? saveIds.map((id) => store.getSave(id)).filter((s): s is Save => s !== null)
    : [];
  const removed = store.removeSaves(saveIds);
  if (runId && removed > 0 && beforeSaves.length > 0) {
    recordAgentChange(
      req,
      {
        action: "remove_saves",
        saves: beforeSaves.map((s) => ({ id: s.id, boardId: s.boardId, itemId: s.itemId, part: s.part })),
      },
      `Removed ${removed} save${removed === 1 ? "" : "s"}`,
    );
  }
  return Response.json({ removed });
});
export const OPTIONS = scopedOptions(path);
