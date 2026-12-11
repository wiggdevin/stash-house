import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/agent/conversations?scope=<scopeKey>: ConversationsResponse, newest first, up to 200 (the store's maximum,
 * W1-C fix batch 1: the switcher and restore reach older threads). Owner: Agent-A.
 */
import { parseScopeKey, scopeKey } from "@stash/schema";
import { agentStore } from "@/agent-server/state";
import { rejectForeignCaller, guarded } from "@/library/server/http";

export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  const scope = parseScopeKey(new URL(req.url).searchParams.get("scope") ?? "");
  if (!scope) return Response.json({ error: "scope must be library or canvas:<id>" }, { status: 400 });
  return Response.json({ conversations: agentStore(requestStoreScope(req)).listConversations(scopeKey(scope), 200) });
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/agent/conversations", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/agent/conversations");
