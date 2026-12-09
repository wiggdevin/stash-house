import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/makes/:makeId/storyboard/sheet {format png|pdf, scale 1|2}: the storyboard's contact sheet, one headless
 * render of every shot in a grid with captions, recorded as a `sheet-…` output. 503 when Chromium is missing, 429 when
 * busy, 504 on time. Person route (same-origin callers only). Owner: S1.
 */
import { MakeStore, getStore } from "@stash/data";
import { MakeIdSchema, MakeOutputSchema, MakeSchema, mediaUrl } from "@stash/schema";
import { z } from "zod";
import { badInput, guarded, notFound, readOptionalJson, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { makeErrorResponse, ownOrigin } from "@/library/server/export/errors";
import { exportSheet } from "@/maker/storyboard/server/sheet-export";

type Ctx = { params: Promise<{ makeId: string }> };
const InputSchema = z.strictObject({ format: z.enum(["png", "pdf"]).default("png"), scale: z.union([z.literal(1), z.literal(2)]).default(1) });
const ResponseSchema = z.object({ make: MakeSchema, output: MakeOutputSchema, url: z.string() });

async function handlePOST(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).makeId);
  const make = MakeIdSchema.safeParse(id).success ? new MakeStore(getStore(requestStoreScope(req))).get(id) : null;
  if (!make || make.makeType !== "storyboard") return notFound("unknown storyboard");
  // An absent body is the defaults; a bad one is a 400, never the defaults (3z W2).
  const body = await readOptionalJson(req);
  if (!body.ok) return body.res;
  const parsed = InputSchema.safeParse(body.body === undefined ? {} : body.body);
  if (!parsed.success) return badInput(parsed.error.issues);
  try {
    const done = await exportSheet(requestStoreScope(req), make, parsed.data, ownOrigin(req));
    return Response.json(ResponseSchema.parse({ ...done, url: mediaUrl(done.output.media) }), { status: 201 });
  } catch (e) {
    return makeErrorResponse(e);
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/makes/[makeId]/storyboard/sheet", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/storyboard/sheet");
