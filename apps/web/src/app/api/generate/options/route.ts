import { apiRoute, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { agentServerConfig, paidRunAllowed } from "@/agent-server/config";
import { localDay } from "@/agent-server/costs";
import { errorResponse } from "@/agent-server/errors";
import { getProvider } from "@/agent-server/providers";
import { publicOptions } from "@/agent-server/providers/options";
import { recoverOpenJobs } from "@/agent-server/jobs";
import { agentStore } from "@/agent-server/state";

const path = "/api/generate/options";
export const GET = apiRoute(path, "GET", (req) => {
  try {
    const config = agentServerConfig(), scope = requestStoreScope(req);
    recoverOpenJobs(scope);
    const store = agentStore(scope), cap = { spentToday: store.spentOn(localDay()), dailyCap: config.dailyCap };
    const options = publicOptions(getProvider(config.provider).table, paidRunAllowed(config)), canvas = new URL(req.url).searchParams.get("canvas");
    if (!canvas) return Response.json({ options, cap });
    return canvas.length > 100 ? Response.json({ error: "The canvas id is too long." }, { status: 400 }) : Response.json({ options, cap, open: store.listOpenJobs().filter((j) => j.canvasId === canvas && !!j.frameId) });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
