import { MergeBoardsInputSchema, MergeImpactSchema } from "@stash/schema";
import { BoardToolError, isStoreChangeEmpty, mergeBoards, mergeBoardsWithChange } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { jsonRoute, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, recordAgentChange } from "../../../_agent-receipt";

const path = "/api/boards/[id]/merge";
type Ctx = { params: Promise<{ id: string }> };

// Same contract as boardToolRoute (preview query, BoardToolError statuses, owner-only in Google mode), plus the
// request, so an agent run's merge records its exact typed change.
export const POST = jsonRoute(path, "POST", MergeBoardsInputSchema, async (data, req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), preview = new URL(req.url).searchParams.get("preview") === "1";
  try {
    const store = storeOf(req);
    if (readAuthConfig().mode === "google") store.assertOwner();
    if (preview || !agentRunIdOf(req)) return Response.json({ preview, impact: MergeImpactSchema.parse(mergeBoards(store, id, data, { preview })) });
    const { impact, change } = mergeBoardsWithChange(store, id, data);
    if (!isStoreChangeEmpty(change)) {
      const n = new Set(data.sourceIds).size, title = store.getBoard(id)?.title ?? id;
      recordAgentChange(req, change, `Merged ${n} board${n === 1 ? "" : "s"} into "${title}"`);
    }
    return Response.json({ preview, impact: MergeImpactSchema.parse(impact) });
  } catch (e) {
    if (e instanceof BoardToolError) return Response.json({ error: readAuthConfig().mode === "google" && e.status === 404 ? "not found" : e.message }, { status: e.status });
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
