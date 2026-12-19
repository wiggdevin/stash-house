import { isStoreAccessError } from "@stash/data";
import { ReorderBoardsInputSchema } from "@stash/schema";
import { badInput, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/boards/reorder";

export const POST = jsonRoute(path, "POST", ReorderBoardsInputSchema, (data, req) => {
  try {
    storeOf(req).reorderBoards(data.boardIds);
    return Response.json({ ok: true });
  } catch (e) {
    if (isStoreAccessError(e)) throw e;
    if (e instanceof Error) return badInput(e.message);
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
