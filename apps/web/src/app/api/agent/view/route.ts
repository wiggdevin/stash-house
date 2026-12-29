import { z } from "zod";
import { AGENT_ATTACHMENTS_MAX, FrameTimesMsSchema, MotionWindowSchema, PictureStopsSchema, SiteFrameViewSchema } from "@stash/schema";
import { errorResponse } from "@/agent-server/errors";
import { VIEW_MAX_FRAMES, VIEW_MAX_ITEMS, viewAttachments, viewFrames, viewItems } from "@/agent-server/view";
import { apiRoute, assertGoogleRun, parseJson, requestStoreScope, requireLiveRun, scopedOptions } from "@/lib/api-kit";
import { ownOrigin } from "@/library/server/export/errors";

export const dynamic = "force-dynamic";
const path = "/api/agent/view";
const BodySchema = z.union([
  z.strictObject({ items: z.array(z.strictObject({ itemId: z.string().min(1).max(200), part: z.string().max(100).nullable().optional(), motion: MotionWindowSchema.optional(), stops: PictureStopsSchema.optional() })).min(1).max(VIEW_MAX_ITEMS) }),
  z.strictObject({ attachments: z.array(z.number().int().min(1).max(AGENT_ATTACHMENTS_MAX)).min(1).max(AGENT_ATTACHMENTS_MAX) }),
  z.strictObject({ frames: z.array(z.string().min(1).max(100)).min(1).max(VIEW_MAX_FRAMES), site: SiteFrameViewSchema.optional(), timesMs: FrameTimesMsSchema.optional() }),
]);

export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const { run, isGoogle } = requireLiveRun(req, "only a live agent run may view items");
    const parsed = await parseJson(req, BodySchema, 16 * 1024);
    if (!parsed.ok) return parsed.res;
    const scope = requestStoreScope(req);
    if (isGoogle) assertGoogleRun(req, run);
    const body = parsed.data;
    const result = "frames" in body ? await viewFrames(run, body.frames, ownOrigin(req), {}, req.signal, body.timesMs, body.site)
      : "attachments" in body ? await viewAttachments(run, body.attachments, undefined, req.signal)
      : await viewItems(scope, run, body.items, undefined, req.signal);
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
