import { DuplicateBoardInputSchema, DuplicateImpactSchema } from "@stash/schema";
import { duplicateBoard } from "@stash/data";
import { boardToolRoute, scopedOptions } from "@/lib/api-kit";

const path = "/api/boards/[id]/duplicate";
export const POST = boardToolRoute(path, DuplicateBoardInputSchema, (store, id, data, preview) => {
  const { boardId, ...impact } = duplicateBoard(store, id, data, { preview });
  return Response.json({ preview, impact: DuplicateImpactSchema.parse(impact), board: boardId ? store.getBoard(boardId) : null }, { status: preview ? 200 : 201 });
});
export const OPTIONS = scopedOptions(path);
