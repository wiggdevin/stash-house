import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/generate/estimate: GenEstimateRequest in, GenEstimateResponse out. Spends nothing and sends nothing.
 * Owner: Agent-A.
 */
import { CANVAS_ID_PATTERN, GenEstimateRequestSchema } from "@stash/schema";
import { agentRunOf, errorResponse } from "@/agent-server/errors";
import { estimateForRequest } from "@/agent-server/jobs";
import { badInput, readJson, rejectForeignCaller, guarded } from "@/library/server/http";

async function handlePOST(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  try {
    const runId = agentRunOf(req);
    const parsed = GenEstimateRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badInput(parsed.error.issues);
    if (parsed.data.canvas && !CANVAS_ID_PATTERN.test(parsed.data.canvas.canvasId)) return badInput("bad canvas id");
    return Response.json({ estimate: await estimateForRequest(requestStoreScope(req), parsed.data, runId) });
  } catch (e) {
    return errorResponse(e);
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/generate/estimate", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/generate/estimate");
