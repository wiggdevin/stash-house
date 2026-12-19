import { isStoreAccessError, ReceiptStore } from "@stash/data";
import { UpdateBoardInputSchema } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { childBoards, findBoard, itemExists } from "@/library/server/catalog";
import { unavailableBoard } from "@/library/server/http";
import { agentRunIdOf, agentWrite, commitAgentChange, isAgentChangeRefused } from "../../_agent-receipt";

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
  const agent = agentRunIdOf(req) !== null;
  try {
    const { board } = agentWrite(req, store, () => {
      const before = agent ? store.getBoard(id) : null;
      return { before, board: store.updateBoard(id, data) };
    }, ({ before, board }) => (before && board ? { change: { action: "update_board", boardId: id, before }, label: `Updated board "${board.title}"` } : null));
    if (!board) return unavailableBoard(id);
    return Response.json({ board });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    if (isStoreAccessError(e)) throw e;
    if (e instanceof Error) return badInput(e.message);
    throw e;
  }
});
export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), store = storeOf(req), preview = new URL(req.url).searchParams.get("preview") === "1";
  const agent = agentRunIdOf(req) !== null;
  // The whole delete is one transaction; with a run header it is also the write that commits only with its change.
  const run = (): { res: Response; trash: { id: string } | null; title: string } => store.transaction(() => {
    const parent = store.getBoard(id);
    if (!parent) return { res: unavailableBoard(id), trash: null, title: "" };
    const boards = store.listBoards(), ids = new Set([id]);
    let removedSaves = parent.itemCount;
    for (const key of ids) for (const child of boards) if (child.parentId === key && !ids.has(child.id)) { ids.add(child.id); removedSaves += child.itemCount; }
    const orderedIds = [...ids];
    const impact = { boardIds: orderedIds, removedSaves };
    if (preview) return { res: Response.json({ preview, impact }), trash: null, title: parent.title };
    const saves = agent ? store.listSaves(id) : [];
    const tree = agent
      ? orderedIds
          .map((bid) => {
            const b = store.getBoard(bid);
            return b ? { board: b, saves: store.listSaves(bid) } : null;
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      : [];
    if (!store.deleteBoard(id)) return { res: notFound("unknown user board"), trash: null, title: parent.title };
    const trash = agent ? new ReceiptStore(store).trashEntity("board", id, { board: parent, saves, tree }) : null;
    return { res: Response.json({ deleted: id, ...impact }), trash, title: parent.title };
  });
  // A preview writes nothing, so it never needs (or is refused for) a run.
  if (preview || !agent) return run().res;
  try {
    return commitAgentChange(req, store, run, ({ trash, title }) =>
      trash ? { change: { action: "delete_board", trashId: trash.id, boardId: id }, label: `Deleted board "${title}"` } : null).res;
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
