import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/makes/:makeId/storyboard/animatic: the storyboard as an MP4, one still per shot with its length and its cut
 * or fade, recorded as an `animatic-…` output. 201 with the output and its URL; 429 while a clip or animatic renders,
 * 503 without ffmpeg or Chromium, 422 when the render fails its checks, 504 on time. Person route (same-origin callers
 * only). Owner: S2.
 */
import { MakeStore, getStore } from "@stash/data";
import { ClipBusyError, ClipInputError, ClipUnavailableError, ToolRunError } from "@stash/maker/clip";
import { MakeIdSchema, MakeOutputSchema, MakeSchema, mediaUrl } from "@stash/schema";
import { z } from "zod";
import { guarded, notFound, refuseBody, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { makeErrorResponse, ownOrigin } from "@/library/server/export/errors";
import { publicError } from "@/maker/clip/server/jobs";
import { exportAnimatic } from "@/maker/storyboard/server/animatic-export";

type Ctx = { params: Promise<{ makeId: string }> };
const ResponseSchema = z.object({ make: MakeSchema, output: MakeOutputSchema, url: z.string(), durationS: z.number(), expectedS: z.number() });

async function handlePOST(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).makeId);
  const make = MakeIdSchema.safeParse(id).success ? new MakeStore(getStore(requestStoreScope(req))).get(id) : null;
  if (!make || make.makeType !== "storyboard") return notFound("unknown storyboard");
  const refused = await refuseBody(req);
  if (refused) return refused;
  try {
    const done = await exportAnimatic(requestStoreScope(req), make, ownOrigin(req), { signal: req.signal });
    return Response.json(ResponseSchema.parse({ ...done, url: mediaUrl(done.output.media) }), { status: 201 });
  } catch (e) {
    const json = (error: string, status: number) => Response.json({ error }, { status });
    if (e instanceof ClipBusyError) return json(e.message, 429);
    if (e instanceof ClipUnavailableError) return json(e.message, 503);
    if (e instanceof ToolRunError) return json(e.reason === "timeout" ? "the animatic took too long and was stopped" : publicError(e), e.reason === "timeout" ? 504 : 422);
    if (e instanceof ClipInputError) return json(publicError(e), 422);
    return makeErrorResponse(e);
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/makes/[makeId]/storyboard/animatic", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/storyboard/animatic");
