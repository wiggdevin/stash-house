import { isStoreAccessError } from "@stash/data";
import { ReorderBoardsInputSchema } from "@stash/schema";
import { badInput, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, agentWrite, isAgentChangeRefused } from "../../_agent-receipt";

const path = "/api/boards/reorder";

export const POST = jsonRoute(path, "POST", ReorderBoardsInputSchema, (data, req) => {
  try {
    const store = storeOf(req), agent = agentRunIdOf(req) !== null;
    agentWrite(req, store, () => {
      const before = agent ? store.listBoards().map((b, ord) => ({ id: b.id, parentId: b.parentId, ord })) : null;
      store.reorderBoards(data.boardIds, data.parentId);
      return before;
    }, (before) => (before ? { change: { action: "reorder_boards", before }, label: "Reordered boards" } : null));
    return Response.json({ ok: true });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    if (isStoreAccessError(e)) throw e;
    if (e instanceof Error) return badInput(e.message);
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
