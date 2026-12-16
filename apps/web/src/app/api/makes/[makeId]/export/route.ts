import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/makes/:makeId/export {format png|jpg|pdf, scale 1|2, quality?}: render the make's frame in headless
 * Chromium and record the file as an output. 503 when Chromium is missing, 429 when busy, 504 on time. Owner: Maker-B.
 */
import { MakeStore, getStore } from "@stash/data";
import { ExportFrameInputSchema, MakeIdSchema, MakeSchema, MakeOutputSchema, mediaUrl } from "@stash/schema";
import { z } from "zod";
import { badInput, guarded, notFound, readJson, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { exportMake } from "@/library/server/export/make-export";
import { makeErrorResponse, ownOrigin } from "@/library/server/export/errors";

type Ctx = { params: Promise<{ makeId: string }> };
const ExportRequestSchema = ExportFrameInputSchema.extend({ expectFrame: z.string().regex(/^[0-9a-f]{8}$/).optional() });
const ExportResponseSchema = z.object({ make: MakeSchema, output: MakeOutputSchema, url: z.string() });

async function handlePOST(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).makeId);
  const make = MakeIdSchema.safeParse(id).success ? new MakeStore(getStore(requestStoreScope(req))).get(id) : null;
  if (!make) return notFound("unknown make");
  const parsed = ExportRequestSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  if (make.makeType === "site" && make.rev > 0) return Response.json({ error: "For a built site use site/export. Frame export cannot draw the built page." }, { status: 422 });
  try {
    const done = await exportMake(requestStoreScope(req), make, parsed.data, ownOrigin(req));
    const url = mediaUrl(done.output.media);
    return Response.json(ExportResponseSchema.parse({ ...done, url }), { status: 201 });
  } catch (e) {
    return makeErrorResponse(e);
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/makes/[makeId]/export", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/export");
