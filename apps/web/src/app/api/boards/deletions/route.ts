import { deleteBoardsWithUndo, previewBoardDeletion } from "@stash/data";
import { DeleteBoardsInputSchema } from "@stash/schema";
import { jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { boardDeletionError, smartRunRefusal } from "@/library/server/smart-routes";

const path = "/api/boards/deletions";
/**
 * Deletes one or more user boards (with every board below them and their saves; items stay in the library), or with
 * `preview: true` only says what that would remove, with a `digest` the delete must send back: when the boards or
 * saves changed since, the delete answers 409 `changed` with the new impact. The answer's `undoId` puts back exactly
 * those boards and saves. A tree too large to undo is refused whole (413 too_large), preview included.
 */
export const POST = jsonRoute(path, "POST", DeleteBoardsInputSchema, (data, req) => {
  const refused = smartRunRefusal(req);
  if (refused) return refused;
  const store = storeOf(req);
  try {
    if (data.preview) { const { roots: _r, ...impact } = previewBoardDeletion(store, data.boardIds); return Response.json({ preview: true, impact }); }
    const { undoId, ...impact } = deleteBoardsWithUndo(store, data.boardIds, data.digest ?? null);
    return Response.json({ deleted: impact.boardIds, impact, undoId });
  } catch (e) { return boardDeletionError(e); }
});
export const OPTIONS = scopedOptions(path);
