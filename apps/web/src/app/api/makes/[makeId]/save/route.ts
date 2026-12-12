import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/makes/:makeId/save {title?, boardIds?}: save the make back to the library (Made board, plus the named
 * user boards). Answers {make, item}. Owner: Maker-B.
 */
import { z } from "zod";
import { MakeStore, getStore } from "@stash/data";
import { MakeIdSchema, MakeSchema, SaveMakeInputSchema, StashItemSchema } from "@stash/schema";
import { badInput, guarded, notFound, readJson, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { MakeSaveError, saveMake } from "@/library/server/export/make-save";
import { makeErrorResponse, ownOrigin } from "@/library/server/export/errors";

type Ctx = { params: Promise<{ makeId: string }> };
const SaveResponseSchema = z.object({ make: MakeSchema, item: StashItemSchema });
const SaveRequestSchema = SaveMakeInputSchema.extend({
  expectRev: z.number().int().nonnegative().optional(),
  expectFrame: z.string().regex(/^[0-9a-f]{8}$/).optional(),
});

async function handlePOST(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).makeId);
  const make = MakeIdSchema.safeParse(id).success ? new MakeStore(getStore(requestStoreScope(req))).get(id) : null;
  if (!make) return notFound("unknown make");
  const parsed = SaveRequestSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  try {
    if (make.makeType === "clip" && parsed.data.expectRev !== undefined && parsed.data.expectRev !== make.rev) {
      throw new MakeSaveError("This clip changed elsewhere. Reload the page before saving to Made.", 409);
    }
    return Response.json(SaveResponseSchema.parse(await saveMake(requestStoreScope(req), make, parsed.data, ownOrigin(req))), { status: 201 });
  } catch (e) {
    return makeErrorResponse(e);
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/makes/[makeId]/save", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/save");
