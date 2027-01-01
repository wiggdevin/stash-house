import { DuplicateBoardInputSchema, DuplicateImpactSchema } from "@stash/schema";
import { duplicateBoard, duplicateBoardWithChange } from "@stash/data";
import { boardToolErrorResponse, jsonRoute, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, changedRows, commitAgentChange, isAgentChangeRefused } from "../../../_agent-receipt";

const path = "/api/boards/[id]/duplicate";
type Ctx = { params: Promise<{ id: string }> };

// Same contract as boardToolRoute (preview query, BoardToolError statuses), plus the request, so an agent run's
// duplicate commits only with its exact typed change (the new board and its saves) on the run's receipt.
export const POST = jsonRoute(path, "POST", DuplicateBoardInputSchema, async (data, req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), preview = new URL(req.url).searchParams.get("preview") === "1";
  try {
    const store = storeOf(req);
    const plain = (): { impact: unknown; boardId: string | undefined } => {
      const { boardId, ...impact } = duplicateBoard(store, id, data, { preview });
      return { impact, boardId };
    };
    const { impact, boardId } = preview || !agentRunIdOf(req)
      ? plain()
      : commitAgentChange(req, store, () => duplicateBoardWithChange(store, id, data), (r) => {
        const change = changedRows(r.change);
        const title = store.getBoard(id)?.title ?? id;
        return change ? { change, label: `Duplicated board "${title}" as "${r.impact.title}"` } : null;
      });
    const body = { preview, impact: DuplicateImpactSchema.parse(impact), board: boardId ? store.getBoard(boardId) : null };
    return Response.json(body, { status: preview ? 200 : 201 });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    const res = boardToolErrorResponse(e);
    if (res) return res;
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
