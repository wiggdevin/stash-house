import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope,requestContext,RequestScopeError } from "@/lib/auth/context";
/**
 * POST /api/agent/view: the stash MCP server's view_items. Only a live chat run may call it (x-stash-agent-run).
 * Body { items: [{ itemId, part? }] } (1..6); answers { images: [{ itemId, part, title, width, height, mimeType, data }],
 * skipped: [{ itemId, part, reason }] }. Local media only, downscaled (agent-server/view.ts). Owner: Agent-A.
 * Body { frames: [frameId], timesMs?, site?: {width?, act?, progress?} } (1..3, view_frame): frames of the run's own canvas, rendered; answers { images: [{ frameId,
 * name, width, height, mimeType, data }], skipped: [{ frameId, reason }] }.
 */
import { z } from "zod";
import { SiteFrameViewSchema, FrameTimesMsSchema, MotionWindowSchema } from "@stash/schema";
import { agentRunOf, AgentHttpError, errorResponse } from "@/agent-server/errors";
import { readAuthConfig } from "@/lib/auth/config";
import { liveRun,liveRunForContext } from "@/agent-server/state";
import { VIEW_MAX_FRAMES, VIEW_MAX_ITEMS, viewFrames, viewItems } from "@/agent-server/view";
import { ownOrigin } from "@/library/server/export/errors";
import { badInput, guarded, readJson, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";

const BodySchema = z.union([
  z.strictObject({
    items: z.array(z.strictObject({ itemId: z.string().min(1).max(200), part: z.string().max(100).nullable().optional(), motion: MotionWindowSchema.optional() })).min(1).max(VIEW_MAX_ITEMS),
  }),
  z.strictObject({ frames: z.array(z.string().min(1).max(100)).min(1).max(VIEW_MAX_FRAMES), site: SiteFrameViewSchema.optional(), timesMs: FrameTimesMsSchema.optional() }),
]);

async function handlePOST(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  try {
    const runId = agentRunOf(req);
    const run = liveRun(runId);
    if (!run) {if(readAuthConfig().mode==="google")throw new RequestScopeError(403);throw new AgentHttpError(403, "only a live agent run may view items");}
    const parsed = BodySchema.safeParse(await readJson(req, 16 * 1024));
    if (!parsed.success) return badInput(parsed.error.issues);
    const scope=requestStoreScope(req);
    if(readAuthConfig().mode==="google"){
      const actor=requestContext(req);
      if(actor.credentialKind!=="run"||liveRunForContext(actor)!==run)throw new RequestScopeError(403);
    }
    const body = parsed.data;
    const result = "frames" in body ? await viewFrames(run, body.frames, ownOrigin(req), {}, req.signal, body.timesMs, body.site) : await viewItems(scope, run, body.items, undefined, req.signal);
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/agent/view", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/agent/view");
