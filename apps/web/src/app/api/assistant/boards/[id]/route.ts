import { deleteBoardWithChange, isAgentChangeTooLargeError, ReceiptStore } from "@stash/data";
import { notFound, safeDecode, scopedOptions } from "@/lib/api-kit";
import { ASSISTANT_BOARD_SCOPE, ASSISTANT_LIMITS, ASSISTANT_RECEIPT_SCOPE, assistantRoute, takeAssistantQuota } from "@/assistant-server/guard";
import { assistantBoardCreator, forgetAssistantBoard, recordAssistantBoard, returnQuota } from "@/assistant-server/ledger";

export const dynamic = "force-dynamic";
const path = "/api/assistant/boards/[id]";
const noStore = { "cache-control": "no-store" };
const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: noStore });

/**
 * Deletes one board this same connection created (the ledger names its creator by board id and creation time), under
 * the board grant. Any other board is refused: library boards, the owner's boards, another connection's, and a board
 * put back by undo. The delete is recorded as a receipt in the same transaction, so the app can undo it; items stay.
 */
export const DELETE = assistantRoute(path, "DELETE", ASSISTANT_BOARD_SCOPE, "delete_board", async ({ credential, store }, _req, ctx: { params: Promise<{ id: string }> }) => {
  const id = safeDecode((await ctx.params).id), board = id && id.length <= 200 ? store.getBoard(id) : null;
  if (!board || !id) return notFound("unknown board; use a board id from list_boards");
  const createdAt = board.createdAt;
  if (!createdAt || assistantBoardCreator(store.scope, board.id, createdAt) !== credential.id) {
    return refuse(403, "forbidden: this connection may delete only boards it created itself");
  }
  if (store.listBoards().some((b) => b.parentId === board.id)) return refuse(409, "this board holds other boards; only the owner can delete it, in Stash House");
  const quota = takeAssistantQuota(store, credential, "boardDeletes", ASSISTANT_LIMITS.boardDeletesPerDay);
  if (quota) return quota;
  // Forget the creator first: if anything below fails it is noted again, and a board put back by undo is never deletable.
  forgetAssistantBoard(store.scope, board.id, createdAt);
  const undoFailure = () => { recordAssistantBoard(store.scope, board.id, createdAt, credential.id); returnQuota(store.scope, credential.id, "boardDeletes", 1); };
  try {
    const done = store.transaction(() => {
      const typed = deleteBoardWithChange(store, id);
      if (!typed) return null;
      const receipt = new ReceiptStore(store).record({
        runId: `assistant:${credential.id}`.slice(0, 120), scope: ASSISTANT_RECEIPT_SCOPE,
        summary: `${credential.name.slice(0, 100)} deleted board "${board.title.slice(0, 200)}"`, changes: [typed.change],
      });
      return { removedSaves: typed.removedSaves, receiptId: receipt.id };
    });
    if (!done) { undoFailure(); return notFound("unknown board; use a board id from list_boards"); }
    return Response.json({ deleted: id, ...done }, { headers: noStore });
  } catch (e) {
    undoFailure();
    if (isAgentChangeTooLargeError(e)) return refuse(413, "this board holds too many saves to delete with undo; only the owner can delete it, in Stash House");
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
