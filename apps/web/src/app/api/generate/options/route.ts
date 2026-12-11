import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * GET /api/generate/options: GenOptionsResponse, the configured provider's options table (models, levels, defaults;
 * no prices: those come from the estimate). Spends nothing; lazy recovery may follow an accepted job. Same fence as the estimate route.
 * W1-B2: also `cap`, today's spend (open reservations included) and the daily cap, so Run all can check its total
 * against what is left before it starts anything.
 * W1-B2 fix batch 1: `?canvas=<id>` adds `open`, the requester's open jobs (initiated or in progress) that land in a frame
 * of that canvas, read from the job store: a reloaded page shows their busy marks. No new generation.
 */
import { requestStoreScope } from "@/lib/auth/context";
import { agentServerConfig, paidRunAllowed } from "@/agent-server/config";
import { localDay } from "@/agent-server/costs";
import { errorResponse } from "@/agent-server/errors";
import { getProvider } from "@/agent-server/providers";
import { publicOptions } from "@/agent-server/providers/options";
import { recoverOpenJobs } from "@/agent-server/jobs";
import { agentStore } from "@/agent-server/state";
import { rejectForeignCaller, guarded } from "@/library/server/http";

async function handleGET(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  try {
    const config = agentServerConfig();
    const scope = requestStoreScope(req);
    recoverOpenJobs(scope);
    const store = agentStore(scope);
    const cap = { spentToday: store.spentOn(localDay()), dailyCap: config.dailyCap };
    const options = publicOptions(getProvider(config.provider).table, paidRunAllowed(config));
    const canvas = new URL(req.url).searchParams.get("canvas");
    if (!canvas) return Response.json({ options, cap });
    if (canvas.length > 100) return Response.json({ error: "The canvas id is too long." }, { status: 400 });
    const open = store.listOpenJobs().filter((j) => j.canvasId === canvas && !!j.frameId);
    return Response.json({ options, cap, open });
  } catch (e) {
    return errorResponse(e);
  }
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/generate/options", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/generate/options");
