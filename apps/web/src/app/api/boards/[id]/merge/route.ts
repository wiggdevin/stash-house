import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/boards/:id/merge (MergeBoardsInput: sourceIds into :id). `?preview=1` answers the MergeImpact and changes
 * nothing. User boards only; library boards answer 404. Owner: Maker-B.
 */
import { MergeBoardsInputSchema, MergeImpactSchema } from "@stash/schema";
import { BoardToolError, getStore, mergeBoards } from "@stash/data";
import { badInput, guarded, readJson, rejectForeignCaller, safeDecode } from "@/library/server/http";

type Ctx = { params: Promise<{ id: string }> };

async function handlePOST(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  const parsed = MergeBoardsInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const preview = new URL(req.url).searchParams.get("preview") === "1";
  try {
    const store = getStore(requestStoreScope(req));
    if (readAuthConfig().mode === "google") store.assertOwner();
    const impact = mergeBoards(store, id, parsed.data, { preview });
    return Response.json({ preview, impact: MergeImpactSchema.parse(impact) });
  } catch (e) {
    if (e instanceof BoardToolError) return Response.json({ error: readAuthConfig().mode === "google" && e.status === 404 ? "not found" : e.message }, { status: e.status });
    throw e;
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/boards/[id]/merge", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/boards/[id]/merge");
