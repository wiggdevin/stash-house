import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * GET /api/generate/options: GenOptionsResponse, the configured provider's options table (models, levels, defaults;
 * no prices: those come from the estimate). Spends nothing and calls no provider. Same fence as the estimate route.
 */
import { agentServerConfig, paidRunAllowed } from "@/agent-server/config";
import { errorResponse } from "@/agent-server/errors";
import { getProvider } from "@/agent-server/providers";
import { publicOptions } from "@/agent-server/providers/options";
import { rejectForeignCaller, guarded } from "@/library/server/http";

async function handleGET(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  try {
    const config = agentServerConfig();
    return Response.json({ options: publicOptions(getProvider(config.provider).table, paidRunAllowed(config)) });
  } catch (e) {
    return errorResponse(e);
  }
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/generate/options", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/generate/options");
