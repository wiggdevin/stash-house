import { GEN_PROMPT_MAX, GenerateRequestSchema } from "@stash/schema";
import { agentRunOf, errorResponse } from "@/agent-server/errors";
import { startJob } from "@/agent-server/jobs";
import { apiRoute, badInput, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { readJson } from "@/library/server/http";

const path = "/api/generate";
export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const runId = agentRunOf(req), parsed = GenerateRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) {
      return parsed.error.issues.some((i) => i.path[0] === "prompt" && i.code === "too_big")
        ? Response.json({ error: `Prompt must be at most ${GEN_PROMPT_MAX.toLocaleString("en-US")} characters.`, detail: parsed.error.issues }, { status: 400 })
        : badInput(parsed.error.issues);
    }
    return Response.json({ job: await startJob(requestStoreScope(req), parsed.data, { requestedBy: "user", runId }) }, { status: 202 });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
