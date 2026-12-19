import { apiRoute, notFound, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { errorResponse } from "@/agent-server/errors";
import { approvalStatus, getJob } from "@/agent-server/jobs";

const path = "/api/generate/[jobId]";
export const GET = apiRoute(path, "GET", async (req, ctx: { params: Promise<{ jobId: string }> }) => {
  try {
    const { jobId } = await ctx.params, scope = requestStoreScope(req);
    if (/^a_[0-9a-f]{32}$/.test(jobId)) return Response.json({ key: await approvalStatus(scope, jobId) });
    const job = /^g_[0-9a-f]{32}$/.test(jobId) ? getJob(scope, jobId) : null;
    return job ? Response.json({ job }) : notFound("job not found");
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
