import { isStoreAccessError, ReceiptStore } from "@stash/data";
import { UpdateBoardInputSchema } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { childBoards, findBoard, itemExists } from "@/library/server/catalog";
import { unavailableBoard } from "@/library/server/http";
import { agentRunIdOf, recordAgentChange } from "../../_agent-receipt";

const path = "/api/boards/[id]";
type Ctx = { params: Promise<{ id: string }> };

export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), store = storeOf(req), board = findBoard(id, store);
  return board ? Response.json({ board, children: board.origin === "user" ? childBoards(id, store) : [] }) : notFound("unknown board");
});
export const PATCH = jsonRoute(path, "PATCH", UpdateBoardInputSchema, async (data, req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), store = storeOf(req);
  if (data.cover && !itemExists(data.cover, store)) return readAuthConfig().mode === "google" ? notFound() : badInput(`unknown cover item ${data.cover}`);
  if (data.parentId !== undefined && data.parentId !== null) {
    if (data.parentId === id) return badInput("a board cannot be its own parent");
    if (!store.getBoard(data.parentId)) return readAuthConfig().mode === "google" ? notFound() : badInput(`unknown parent board ${data.parentId}`);
  }
  try {
    const before = agentRunIdOf(req) ? store.getBoard(id) : null;
    const board = store.updateBoard(id, data);
    if (!board) return unavailableBoard(id);
    if (before) recordAgentChange(req, { action: "update_board", boardId: id, before }, `Updated board "${board.title}"`);
    return Response.json({ board });
  } catch (e) {
    if (isStoreAccessError(e)) throw e;
    if (e instanceof Error) return badInput(e.message);
    throw e;
  }
});
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), store = storeOf(req), preview = new URL(req.url).searchParams.get("preview") === "1";
  const runId = agentRunIdOf(req);
  return store.transaction(() => {
    const parent = store.getBoard(id);
    if (!parent) return unavailableBoard(id);
    const boards = store.listBoards(), ids = new Set([id]);
    let removedSaves = parent.itemCount;
    for (const key of ids) for (const child of boards) if (child.parentId === key && !ids.has(child.id)) { ids.add(child.id); removedSaves += child.itemCount; }
    const orderedIds = [...ids];
    const impact = { boardIds: orderedIds, removedSaves };
    if (preview) return Response.json({ preview, impact });
    const saves = runId ? store.listSaves(id) : [];
    const tree = runId
      ? orderedIds
          .map((bid) => {
            const b = store.getBoard(bid);
            return b ? { board: b, saves: store.listSaves(bid) } : null;
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      : [];
    if (!store.deleteBoard(id)) return notFound("unknown user board");
    if (runId) {
      const trash = new ReceiptStore(store).trashEntity("board", id, { board: parent, saves, tree });
      recordAgentChange(req, { action: "delete_board", trashId: trash.id, boardId: id }, `Deleted board "${parent.title}"`);
    }
    return Response.json({ deleted: id, ...impact });
  });
});
export const OPTIONS = scopedOptions(path);
