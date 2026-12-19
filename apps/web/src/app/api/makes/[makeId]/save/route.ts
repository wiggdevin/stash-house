import { z } from "zod";
import { MakeSchema, SaveMakeInputSchema, StashItemSchema } from "@stash/schema";
import { apiRoute, loadMake, parseJson, scopedOptions } from "@/lib/api-kit";
import { MakeSaveError, saveMake } from "@/library/server/export/make-save";
import { makeErrorResponse, ownOrigin } from "@/library/server/export/errors";

const path = "/api/makes/[makeId]/save";
const SaveResponseSchema = z.object({ make: MakeSchema, item: StashItemSchema });
const SaveRequestSchema = SaveMakeInputSchema.extend({ expectRev: z.number().int().nonnegative().optional(), expectFrame: z.string().regex(/^[0-9a-f]{8}$/).optional() });

export const POST = apiRoute(path, "POST", async (req, ctx: { params: Promise<{ makeId: string }> }) => {
  const loaded = await loadMake(req, ctx);
  if (loaded instanceof Response) return loaded;
  const body = await parseJson(req, SaveRequestSchema);
  if (!body.ok) return body.res;
  try {
    if (loaded.make.makeType === "clip" && body.data.expectRev !== undefined && body.data.expectRev !== loaded.make.rev) {
      throw new MakeSaveError("This clip changed elsewhere. Reload the page before saving to Made.", 409);
    }
    return Response.json(SaveResponseSchema.parse(await saveMake(loaded.scope, loaded.make, body.data, ownOrigin(req))), { status: 201 });
  } catch (e) { return makeErrorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
