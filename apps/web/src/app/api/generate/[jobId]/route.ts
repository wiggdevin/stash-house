import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/generate/:jobId: GenJobResponse (poll until success or failure). GET /api/generate/:approvalKey
 * (`a_<hex>`, fix batch 1 B-05): GenKeyStatusResponse, what that estimate card may offer. Owner: Agent-A.
 */
import { errorResponse } from "@/agent-server/errors";
import { approvalStatus, getJob } from "@/agent-server/jobs";
import { notFound, rejectForeignCaller, guarded } from "@/library/server/http";

const JOB_ID_RE = /^g_[0-9a-f]{32}$/;
const APPROVAL_KEY_RE = /^a_[0-9a-f]{32}$/;

async function handleGET(req: Request, ctx: { params: Promise<{ jobId: string }> }) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  try {
    const { jobId } = await ctx.params;
    if (APPROVAL_KEY_RE.test(jobId)) return Response.json({ key: await approvalStatus(requestStoreScope(req), jobId) });
    if (!JOB_ID_RE.test(jobId)) return notFound("job not found");
    const job = getJob(requestStoreScope(req), jobId);
    return job ? Response.json({ job }) : notFound("job not found");
  } catch (e) {
    return errorResponse(e);
  }
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/generate/[jobId]", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/generate/[jobId]");
