import { ExportFrameInputSchema, MakeOutputSchema, MakeSchema, mediaUrl } from "@stash/schema";
import { z } from "zod";
import { apiRoute, loadMake, parseJson, scopedOptions } from "@/lib/api-kit";
import { exportMake } from "@/library/server/export/make-export";
import { makeErrorResponse, ownOrigin } from "@/library/server/export/errors";

const path = "/api/makes/[makeId]/export";
const ExportRequestSchema = ExportFrameInputSchema.extend({ expectFrame: z.string().regex(/^[0-9a-f]{8}$/).optional() });
const ExportResponseSchema = z.object({ make: MakeSchema, output: MakeOutputSchema, url: z.string() });

export const POST = apiRoute(path, "POST", async (req, ctx: { params: Promise<{ makeId: string }> }) => {
  const loaded = await loadMake(req, ctx);
  if (loaded instanceof Response) return loaded;
  const body = await parseJson(req, ExportRequestSchema);
  if (!body.ok) return body.res;
  if (loaded.make.makeType === "site" && loaded.make.rev > 0) return Response.json({ error: "For a built site use site/export. Frame export cannot draw the built page." }, { status: 422 });
  try {
    const done = await exportMake(loaded.scope, loaded.make, body.data, ownOrigin(req));
    return Response.json(ExportResponseSchema.parse({ ...done, url: mediaUrl(done.output.media) }), { status: 201 });
  } catch (e) { return makeErrorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
