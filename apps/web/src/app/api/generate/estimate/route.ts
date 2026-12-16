import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/generate/estimate: GenEstimateRequest (plus an optional `replaces` approval key) in, GenEstimateResponse
 * out. Spends nothing and sends nothing. Owner: Agent-A.
 */
import { CANVAS_ID_PATTERN, GEN_PROMPT_MAX, GenEstimateRequestSchema } from "@stash/schema";
import { agentRunOf, errorResponse } from "@/agent-server/errors";
import { estimateForRequest } from "@/agent-server/jobs";

const APPROVAL_KEY_RE = /^a_[0-9a-f]{32}$/;
import { badInput, readJson, rejectForeignCaller, guarded } from "@/library/server/http";

async function handlePOST(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  try {
    const runId = agentRunOf(req);
    // `replaces` (fix batch 1, B-05): the approval key of the card this estimate prices again. Not part of the request.
    const body = await readJson(req);
    // `preview` (W2-1b fix batch 1, W1): the price only, no approval key minted (the make bar's live price).
    const { replaces, preview, ...fields } = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : { replaces: undefined, preview: undefined };
    if (replaces !== undefined && (typeof replaces !== "string" || !APPROVAL_KEY_RE.test(replaces))) return badInput("bad replaces key");
    if (preview !== undefined && preview !== true) return badInput("bad preview flag");
    if (preview && replaces !== undefined) return badInput("a preview replaces no key");
    const parsed = GenEstimateRequestSchema.safeParse(body && typeof body === "object" && !Array.isArray(body) ? fields : body);
    if (!parsed.success) {
      if (parsed.error.issues.some((i) => i.path[0] === "prompt" && i.code === "too_big")) {
        return Response.json(
          { error: `Prompt must be at most ${GEN_PROMPT_MAX.toLocaleString("en-US")} characters.`, detail: parsed.error.issues },
          { status: 400 },
        );
      }
      return badInput(parsed.error.issues);
    }
    if (parsed.data.canvas && !CANVAS_ID_PATTERN.test(parsed.data.canvas.canvasId)) return badInput("bad canvas id");
    return Response.json({ estimate: await estimateForRequest(requestStoreScope(req), parsed.data, runId, replaces as string | undefined, preview === true) });
  } catch (e) {
    return errorResponse(e);
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/generate/estimate", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/generate/estimate");
