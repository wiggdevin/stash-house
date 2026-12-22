import { deleteBoardWithChange, isAgentChangeTooLargeError, ReceiptStore } from "@stash/data";
import { notFound, safeDecode, scopedOptions } from "@/lib/api-kit";
import { ASSISTANT_BOARD_SCOPE, ASSISTANT_LIMITS, ASSISTANT_RECEIPT_SCOPE, assistantRoute, quotaRefusal } from "@/assistant-server/guard";
import { assistantBoardCreator, forgetAssistantBoard, takeQuota } from "@/assistant-server/ledger";

export const dynamic = "force-dynamic";
const path = "/api/assistant/boards/[id]";
const noStore = { "cache-control": "no-store" };
const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: noStore });
type Outcome = { status: 403 | 404 | 409 | 429 } | { removedSaves: number; receiptId: string };

/**
 * Deletes one board this same connection created (the ledger names its creator by board id and creation time), under
 * the board grant. Any other board is refused: library boards, the owner's boards, another connection's, and a board
 * put back by undo. One transaction reads the board row, checks its creator, takes the quota, forgets the creator,
 * deletes the board and records the undo receipt: all of it commits, or none of it. Items stay.
 */
export const DELETE = assistantRoute(path, "DELETE", ASSISTANT_BOARD_SCOPE, "delete_board", async ({ credential, store }, _req, ctx: { params: Promise<{ id: string }> }) => {
  const id = safeDecode((await ctx.params).id), now = new Date();
  if (!id || id.length > 200) return notFound("unknown board; use a board id from list_boards");
  let out: Outcome;
  try {
    out = store.transaction((): Outcome => {
      const board = store.getBoard(id);
      if (!board) return { status: 404 };
      // The row's own identity: a board deleted and made again under this id has another creation time.
      const createdAt = board.createdAt;
      if (!createdAt || assistantBoardCreator(store, board.id, createdAt) !== credential.id) return { status: 403 };
      if (store.listBoards().some((b) => b.parentId === board.id)) return { status: 409 };
      if (!takeQuota(store, credential.id, "boardDeletes", ASSISTANT_LIMITS.boardDeletesPerDay, 1, now)) return { status: 429 };
      // Forgotten with the delete: a board put back by undo is never deletable by an assistant again.
      forgetAssistantBoard(store, board.id, createdAt);
      const typed = deleteBoardWithChange(store, id);
      if (!typed) throw new Error("the board vanished inside its own delete");
      const receipt = new ReceiptStore(store).record({
        runId: `assistant:${credential.id}`.slice(0, 120), scope: ASSISTANT_RECEIPT_SCOPE,
        summary: `${credential.name.slice(0, 100)} deleted board "${board.title.slice(0, 200)}"`, changes: [typed.change],
      });
      return { removedSaves: typed.removedSaves, receiptId: receipt.id };
    });
  } catch (e) {
    if (isAgentChangeTooLargeError(e)) return refuse(413, "this board holds too many saves to delete with undo; only the owner can delete it, in Stash House");
    throw e;
  }
  if ("receiptId" in out) return Response.json({ deleted: id, ...out }, { headers: noStore });
  switch (out.status) {
    case 404: return notFound("unknown board; use a board id from list_boards");
    case 403: return refuse(403, "forbidden: this connection may delete only boards it created itself");
    case 409: return refuse(409, "this board holds other boards; only the owner can delete it, in Stash House");
    case 429: return quotaRefusal("boardDeletes", ASSISTANT_LIMITS.boardDeletesPerDay, now);
  }
});
export const OPTIONS = scopedOptions(path);
