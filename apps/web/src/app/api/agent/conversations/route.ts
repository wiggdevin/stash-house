import { record } from "@/agent-server/telemetry";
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
  if (!scope) return Response.json({ error: "scope is required. Use ?scope=library or ?scope=canvas:<id>" }, { status: 400 });
  const owner = requestStoreScope(req);
  const conversations = agentStore(owner).listConversations(scopeKey(scope), 200);
  const runs = record(log=>log.latestByScope(scopeKey(scope)),owner.workspaceId);
  return Response.json({ conversations: conversations.map(c=>({...c,run:runs?.get(c.id)??null})) });
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/agent/conversations", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/agent/conversations");
