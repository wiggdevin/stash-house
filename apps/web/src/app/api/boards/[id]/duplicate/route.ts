import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/boards/:id/duplicate (DuplicateBoardInput). `?preview=1` answers the DuplicateImpact and changes nothing;
 * otherwise 201 with the impact and the new board. User boards only. Owner: Maker-B.
 */
import { DuplicateBoardInputSchema, DuplicateImpactSchema } from "@stash/schema";
import { BoardToolError, duplicateBoard, getStore } from "@stash/data";
import { badInput, guarded, readJson, rejectForeignCaller, safeDecode } from "@/library/server/http";

type Ctx = { params: Promise<{ id: string }> };

async function handlePOST(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  // JSON only, like every write here ({} = the default "<title> copy").
  const parsed = DuplicateBoardInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const preview = new URL(req.url).searchParams.get("preview") === "1";
  try {
    const { boardId, ...impact } = duplicateBoard(getStore(requestStoreScope(req)), id, parsed.data, { preview });
    const board = boardId ? getStore(requestStoreScope(req)).getBoard(boardId) : null;
    return Response.json({ preview, impact: DuplicateImpactSchema.parse(impact), board }, { status: preview ? 200 : 201 });
  } catch (e) {
    if (e instanceof BoardToolError) return Response.json({ error: readAuthConfig().mode === "google" && e.status === 404 ? "not found" : e.message }, { status: e.status });
    throw e;
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/boards/[id]/duplicate", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/boards/[id]/duplicate");
