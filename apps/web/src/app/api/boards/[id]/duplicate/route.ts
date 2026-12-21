import { DuplicateBoardInputSchema, DuplicateImpactSchema } from "@stash/schema";
import { BoardToolError, duplicateBoard, duplicateBoardWithChange } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { jsonRoute, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, changedRows, commitAgentChange, isAgentChangeRefused } from "../../../_agent-receipt";

const path = "/api/boards/[id]/duplicate";
type Ctx = { params: Promise<{ id: string }> };

// Same contract as boardToolRoute (preview query, BoardToolError statuses), plus the request, so an agent run's
// duplicate commits only with its exact typed change (the new board and its saves) on the run's receipt.
export const POST = jsonRoute(path, "POST", DuplicateBoardInputSchema, async (data, req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), preview = new URL(req.url).searchParams.get("preview") === "1";
  try {
    const store = storeOf(req);
    // duplicateBoard answers its impact and the copy's id flat; @stash/data's wrapper nests the impact beside them.
    const plain = (): { impact: unknown; boardId: string | undefined } => {
      const { boardId, ...impact } = duplicateBoard(store, id, data, { preview });
      return { impact, boardId };
    };
    const { impact, boardId } = preview || !agentRunIdOf(req) ? plain() : commitAgentChange(req, store, () => duplicateBoardWithChange(store, id, data), (r) => {
      const change = changedRows(r.change);
      return change ? { change, label: `Duplicated board "${store.getBoard(id)?.title ?? id}" as "${r.impact.title}"` } : null;
    });
    return Response.json({ preview, impact: DuplicateImpactSchema.parse(impact), board: boardId ? store.getBoard(boardId) : null }, { status: preview ? 200 : 201 });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    if (e instanceof BoardToolError) return Response.json({ error: readAuthConfig().mode === "google" && e.status === 404 ? "not found" : e.message }, { status: e.status });
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
