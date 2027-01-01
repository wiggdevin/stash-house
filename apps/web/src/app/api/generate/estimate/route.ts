import { CANVAS_ID_PATTERN, GenEstimateRequestSchema } from "@stash/schema";
import { agentRunOf, errorResponse } from "@/agent-server/errors";
import { estimateForRequest } from "@/agent-server/jobs";
import { apiRoute, badInput, genPromptParseError, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { readJson } from "@/library/server/http";

const path = "/api/generate/estimate", APPROVAL_KEY_RE = /^a_[0-9a-f]{32}$/;
export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const runId = agentRunOf(req), body = await readJson(req);
    const isObj = body && typeof body === "object" && !Array.isArray(body);
    const { replaces, preview, ...fields } = isObj
      ? (body as Record<string, unknown>)
      : { replaces: undefined, preview: undefined };
    if (replaces !== undefined && (typeof replaces !== "string" || !APPROVAL_KEY_RE.test(replaces))) {
      return badInput("bad replaces key");
    }
    if (preview !== undefined && preview !== true) return badInput("bad preview flag");
    if (preview && replaces !== undefined) return badInput("a preview replaces no key");
    const parsed = GenEstimateRequestSchema.safeParse(isObj ? fields : body);
    if (!parsed.success) return genPromptParseError(parsed.error.issues);
    if (parsed.data.canvas && !CANVAS_ID_PATTERN.test(parsed.data.canvas.canvasId)) return badInput("bad canvas id");
    const estimate = await estimateForRequest(
      requestStoreScope(req),
      parsed.data,
      runId,
      replaces as string | undefined,
      preview === true,
    );
    return Response.json({ estimate });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
