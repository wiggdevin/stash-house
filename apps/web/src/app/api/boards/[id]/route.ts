import { deleteBoardWithChange, deleteBoardsWithUndo, previewBoardDeletion, isStoreAccessError, updateBoardWithChange } from "@stash/data";
import { UpdateBoardInputSchema } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { childBoards, findBoard, itemExists } from "@/library/server/catalog";
import { unavailableBoard } from "@/library/server/http";
import { boardDeletionError } from "@/library/server/smart-routes";
import { agentRunIdOf, agentWrite, changedRows, commitAgentChange, isAgentChangeRefused } from "../../_agent-receipt";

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
    // A run's edit records every board row it changed, before and after (typed update_board): its undo refuses once a
    // person edited them since, and otherwise puts exactly the rows before back.
    const out = agentWrite(req, store, () => (agent ? updateBoardWithChange(store, id, data) : { board: store.updateBoard(id, data), change: null }),
      (r) => { const c = changedRows(r?.change); return r?.board && c ? { change: c, label: `Updated board "${r.board.title}"` } : null; });
    const board = out?.board ?? null;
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
  type Deleted = { res: Response; change: Record<string, unknown> | null; title: string };
  // The whole delete is one transaction; with a run header it is also the write that commits only with its change.
  const run = (): Deleted => store.transaction((): Deleted => {
    const parent = store.getBoard(id);
    if (!parent) return { res: unavailableBoard(id), change: null, title: "" };
    const boards = store.listBoards(), ids = new Set([id]);
    let removedSaves = parent.itemCount;
    for (const key of ids) for (const child of boards) if (child.parentId === key && !ids.has(child.id)) { ids.add(child.id); removedSaves += child.itemCount; }
    const orderedIds = [...ids];
    const impact = { boardIds: orderedIds, removedSaves };
    if (preview) {
      // The owner's preview also says when the delete would be refused as too large to undo (413), and gives the
      // digest a confirmed delete (`?digest=`) is checked against.
      if (agent) return { res: Response.json({ preview, impact }), change: null, title: parent.title };
      try { return { res: Response.json({ preview, impact: { ...impact, digest: previewBoardDeletion(store, [id]).digest } }), change: null, title: parent.title }; }
      catch (e) { return { res: boardDeletionError(e), change: null, title: parent.title }; }
    }
    const deleted = { res: Response.json({ deleted: id, ...impact }), title: parent.title };
    // The owner's delete keeps its exact changes server-side: `undoId` puts back these boards and saves (POST
    // /api/boards/deletions/{undoId}/undo). Too large to undo: refused whole (413). `?digest=` from the preview:
    // refused with 409 `changed` when the boards or saves changed since, and with 400 when it is missing, so nothing is
    // deleted that was not shown first.
    if (!agent) {
      const digest = new URL(req.url).searchParams.get("digest");
      if (!digest) return { res: badInput("preview this delete first (?preview=1) and send its digest"), change: null, title: parent.title };
      try {
        const done = deleteBoardsWithUndo(store, [id], digest);
        return { res: Response.json({ deleted: id, ...impact, undoId: done.undoId }), change: null, title: parent.title };
      } catch (e) { return { res: boardDeletionError(e), change: null, title: parent.title }; }
    }
    // A run's delete records the boards and their saves exactly, so each save keeps its id on undo. A tree too large
    // to record that way (lane 1's row limit) is refused before anything is written (413 too-large): its undo could
    // not put the same saves back, and an earlier receipt's typed changes to them would then fail.
    const typed = deleteBoardWithChange(store, id);
    return typed ? { ...deleted, change: typed.change } : { res: notFound("unknown user board"), change: null, title: parent.title };
  });
  // A preview writes nothing, so it never needs (or is refused for) a run.
  if (preview || !agent) return run().res;
  try {
    return commitAgentChange(req, store, run, ({ change, title }) => (change ? { change, label: `Deleted board "${title}"` } : null)).res;
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
