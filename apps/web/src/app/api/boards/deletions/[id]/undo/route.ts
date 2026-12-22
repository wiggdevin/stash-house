import { undoBoardDeletion } from "@stash/data";
import { apiRoute, badInput, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { boardDeletionError, smartRunRefusal } from "@/library/server/smart-routes";

const path = "/api/boards/deletions/[id]/undo";
type Ctx = { params: Promise<{ id: string }> };
/** Puts back exactly the boards and saves a deletion removed (same ids, order and stamps). 409 when anything changed since. */
export const POST = apiRoute(path, "POST", async (req, ctx: Ctx) => {
  const refused = smartRunRefusal(req);
  if (refused) return refused;
  const id = safeDecode((await ctx.params).id);
  if (!/^bd_[0-9a-f]{32}$/.test(id)) return badInput("unknown deletion");
  try { return Response.json({ restored: undoBoardDeletion(storeOf(req), id) }); }
  catch (e) { return boardDeletionError(e); }
});
export const OPTIONS = scopedOptions(path);
