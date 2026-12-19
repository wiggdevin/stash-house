import { CANVAS_ID_PATTERN, GEN_PROMPT_MAX, GenEstimateRequestSchema } from "@stash/schema";
import { agentRunOf, errorResponse } from "@/agent-server/errors";
import { estimateForRequest } from "@/agent-server/jobs";
import { apiRoute, badInput, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { readJson } from "@/library/server/http";

const path = "/api/generate/estimate", APPROVAL_KEY_RE = /^a_[0-9a-f]{32}$/;
export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const runId = agentRunOf(req), body = await readJson(req), isObj = body && typeof body === "object" && !Array.isArray(body);
    const { replaces, preview, ...fields } = isObj ? (body as Record<string, unknown>) : { replaces: undefined, preview: undefined };
    if (replaces !== undefined && (typeof replaces !== "string" || !APPROVAL_KEY_RE.test(replaces))) return badInput("bad replaces key");
    if (preview !== undefined && preview !== true) return badInput("bad preview flag");
    if (preview && replaces !== undefined) return badInput("a preview replaces no key");
    const parsed = GenEstimateRequestSchema.safeParse(isObj ? fields : body);
    if (!parsed.success) {
      return parsed.error.issues.some((i) => i.path[0] === "prompt" && i.code === "too_big")
        ? Response.json({ error: `Prompt must be at most ${GEN_PROMPT_MAX.toLocaleString("en-US")} characters.`, detail: parsed.error.issues }, { status: 400 })
        : badInput(parsed.error.issues);
    }
    if (parsed.data.canvas && !CANVAS_ID_PATTERN.test(parsed.data.canvas.canvasId)) return badInput("bad canvas id");
    return Response.json({ estimate: await estimateForRequest(requestStoreScope(req), parsed.data, runId, replaces as string | undefined, preview === true) });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
