import { isStoreAccessError, reorderBoardsWithChange } from "@stash/data";
import { ReorderBoardsInputSchema } from "@stash/schema";
import { badInput, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, agentWrite, changedRows, isAgentChangeRefused } from "../../_agent-receipt";

const path = "/api/boards/reorder";

export const POST = jsonRoute(path, "POST", ReorderBoardsInputSchema, (data, req) => {
  try {
    const store = storeOf(req), agent = agentRunIdOf(req) !== null;
    // A run's reorder records every board row it moved (typed reorder_boards): its undo refuses once any of them moved
    // again, and otherwise puts exactly those rows back.
    agentWrite(req, store, () => (agent ? reorderBoardsWithChange(store, data.boardIds, data.parentId) : { change: null, plain: store.reorderBoards(data.boardIds, data.parentId) }),
      ({ change }) => { const c = changedRows(change); return c ? { change: c, label: "Reordered boards" } : null; });
    return Response.json({ ok: true });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    if (isStoreAccessError(e)) throw e;
    if (e instanceof Error) return badInput(e.message);
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
