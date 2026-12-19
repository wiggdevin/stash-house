import { addSavesWithChange, isStoreChangeEmpty, removeSavesWithChange } from "@stash/data";
import { CreateSaveInputSchema, MADE_BOARD_ID, RemoveSavesInputSchema, SavedItemsQuerySchema, type StoreAgentChange } from "@stash/schema";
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
  let recorded: { change: StoreAgentChange; label: string } | null = null;
  const res = store.transaction(() => {
    const board = store.getBoard(boardId);
    if (!board) return unavailableBoard(boardId);
    const missing = itemIds.filter((id) => !itemExists(id, store));
    if (missing.length) return readAuthConfig().mode === "google" ? notFound() : notFound(`unknown item: ${missing.slice(0, 5).join(", ")}`);
    if (runId) {
      // An agent run records the exact rows it created, so undo removes those saves and nothing else.
      const { saves, created, change } = addSavesWithChange(store, boardId, itemIds, part ?? null);
      const n = change.rows.saves.length;
      if (!isStoreChangeEmpty(change)) recorded = { change, label: `Saved ${n} item${n === 1 ? "" : "s"} to "${board.title}"` };
      return Response.json({ saves, created }, { status: created ? 201 : 200 });
    }
    const saves = store.addSaves(boardId, itemIds, part ?? null);
    const created = store.getBoard(boardId)!.itemCount > board.itemCount;
    return Response.json({ saves, created }, { status: created ? 201 : 200 });
  });
  const kept = recorded as { change: StoreAgentChange; label: string } | null;
  if (kept) recordAgentChange(req, kept.change, kept.label);
  return res;
});
export const DELETE = jsonRoute(path, "DELETE", RemoveSavesInputSchema, ({ saveIds }, req) => {
  const store = storeOf(req);
  if (agentRunIdOf(req)) {
    const { removed, change } = removeSavesWithChange(store, saveIds);
    const n = change.rows.saves.length;
    if (!isStoreChangeEmpty(change)) recordAgentChange(req, change, `Removed ${n} save${n === 1 ? "" : "s"}`);
    return Response.json({ removed });
  }
  const removed = store.removeSaves(saveIds);
  return Response.json({ removed });
});
export const OPTIONS = scopedOptions(path);
