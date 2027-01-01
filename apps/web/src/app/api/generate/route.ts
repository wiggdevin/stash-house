import { GenerateRequestSchema } from "@stash/schema";
import { agentRunOf, errorResponse } from "@/agent-server/errors";
import { startJob } from "@/agent-server/jobs";
import { apiRoute, genPromptParseError, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { readJson } from "@/library/server/http";

const path = "/api/generate";
export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const runId = agentRunOf(req), parsed = GenerateRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return genPromptParseError(parsed.error.issues);
    const job = await startJob(requestStoreScope(req), parsed.data, { requestedBy: "user", runId });
    return Response.json({ job }, { status: 202 });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
