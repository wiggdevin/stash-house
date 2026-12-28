import { TasteBoardsSchema } from "@stash/schema";
import { errorResponse } from "@/agent-server/errors";
import { inspirationTaste } from "@/inspiration/server/taste";
import { apiRoute, badInput, requestStoreScope, safeDecode, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/inspiration/[id]/taste";
type Ctx = { params: Promise<{ id: string }> };
/** The collection ordered by closeness to what is already saved: `?boards=a&boards=b` learns from those boards alone. */
export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  const boards = TasteBoardsSchema.safeParse(new URL(req.url).searchParams.getAll("boards"));
  if (!boards.success) return badInput("boards must be up to 100 board ids, one per boards parameter");
  try { return Response.json(await inspirationTaste(requestStoreScope(req), safeDecode((await ctx.params).id), boards.data), { headers: { "cache-control": "no-store" } }); }
  catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
