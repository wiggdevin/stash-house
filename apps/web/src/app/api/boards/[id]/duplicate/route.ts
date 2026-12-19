import { DuplicateBoardInputSchema, DuplicateImpactSchema } from "@stash/schema";
import { BoardToolError, duplicateBoard } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { jsonRoute, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, commitAgentChange, isAgentChangeRefused } from "../../../_agent-receipt";
import { duplicateBoardWithChange } from "../../../_store-change-shim";

const path = "/api/boards/[id]/duplicate";
type Ctx = { params: Promise<{ id: string }> };

// Same contract as boardToolRoute (preview query, BoardToolError statuses), plus the request, so an agent run's
// duplicate commits only with its exact typed change (the new board and its saves) on the run's receipt.
export const POST = jsonRoute(path, "POST", DuplicateBoardInputSchema, async (data, req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), preview = new URL(req.url).searchParams.get("preview") === "1";
  try {
    const store = storeOf(req);
    const { boardId, change: _change, ...impact } = preview || !agentRunIdOf(req)
      ? { ...duplicateBoard(store, id, data, { preview }), change: null }
      : commitAgentChange(req, store, () => duplicateBoardWithChange(store, id, data), (r) =>
        r.change ? { change: r.change, label: `Duplicated board "${store.getBoard(id)?.title ?? id}" as "${r.title}"` } : null);
    return Response.json({ preview, impact: DuplicateImpactSchema.parse(impact), board: boardId ? store.getBoard(boardId) : null }, { status: preview ? 200 : 201 });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    if (e instanceof BoardToolError) return Response.json({ error: readAuthConfig().mode === "google" && e.status === 404 ? "not found" : e.message }, { status: e.status });
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
