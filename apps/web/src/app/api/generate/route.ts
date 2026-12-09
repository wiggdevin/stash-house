import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/generate: GenerateRequest in, 202 GenJobResponse (409 estimate_changed, 402 cap_exceeded).
 * A call carrying x-stash-agent-run belongs to that live chat run (allowGeneration, per-run maximum). Owner: Agent-A.
 */
import { GenerateRequestSchema } from "@stash/schema";
import { agentRunOf, errorResponse } from "@/agent-server/errors";
import { startJob } from "@/agent-server/jobs";
import { badInput, readJson, rejectForeignCaller, guarded } from "@/library/server/http";

async function handlePOST(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  try {
    const runId = agentRunOf(req);
    const parsed = GenerateRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badInput(parsed.error.issues);
    const job = await startJob(requestStoreScope(req), parsed.data, { requestedBy: "user", runId });
    return Response.json({ job }, { status: 202 });
  } catch (e) {
    return errorResponse(e);
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/generate", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/generate");
