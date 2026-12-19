import { isStoreAccessError } from "@stash/data";
import { ReorderBoardsInputSchema } from "@stash/schema";
import { badInput, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, recordAgentChange } from "../../_agent-receipt";

const path = "/api/boards/reorder";

export const POST = jsonRoute(path, "POST", ReorderBoardsInputSchema, (data, req) => {
  try {
    const store = storeOf(req);
    const before = agentRunIdOf(req)
      ? store.listBoards().map((b, ord) => ({ id: b.id, parentId: b.parentId, ord }))
      : null;
    store.reorderBoards(data.boardIds, data.parentId);
    if (before) {
      recordAgentChange(req, { action: "reorder_boards", before }, "Reordered boards");
    }
    return Response.json({ ok: true });
  } catch (e) {
    if (isStoreAccessError(e)) throw e;
    if (e instanceof Error) return badInput(e.message);
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
