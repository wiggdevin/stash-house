import { ClipBusyError, ClipInputError, ClipUnavailableError, ToolRunError } from "@stash/maker/clip";
import { MakeOutputSchema, MakeSchema, mediaUrl } from "@stash/schema";
import { z } from "zod";
import { apiRoute, loadMake, scopedOptions } from "@/lib/api-kit";
import { refuseBody } from "@/library/server/http";
import { makeErrorResponse, ownOrigin } from "@/library/server/export/errors";
import { publicError } from "@/maker/clip/server/jobs";
import { exportAnimatic } from "@/maker/storyboard/server/animatic-export";

const path = "/api/makes/[makeId]/storyboard/animatic";
const ResponseSchema = z.object({ make: MakeSchema, output: MakeOutputSchema, url: z.string(), durationS: z.number(), expectedS: z.number() });

export const POST = apiRoute(path, "POST", async (req, ctx: { params: Promise<{ makeId: string }> }) => {
  const loaded = await loadMake(req, ctx, "storyboard", "unknown storyboard");
  if (loaded instanceof Response) return loaded;
  const refused = await refuseBody(req);
  if (refused) return refused;
  try {
    const done = await exportAnimatic(loaded.scope, loaded.make, ownOrigin(req), { signal: req.signal });
    return Response.json(ResponseSchema.parse({ ...done, url: mediaUrl(done.output.media) }), { status: 201 });
  } catch (e) {
    const json = (error: string, status: number) => Response.json({ error }, { status });
    if (e instanceof ClipBusyError) return json(e.message, 429);
    if (e instanceof ClipUnavailableError) return json(e.message, 503);
    if (e instanceof ToolRunError) return json(e.reason === "timeout" ? "the animatic took too long and was stopped" : publicError(e), e.reason === "timeout" ? 504 : 422);
    if (e instanceof ClipInputError) return json(publicError(e), 422);
    return makeErrorResponse(e);
  }
});
export const OPTIONS = scopedOptions(path);
