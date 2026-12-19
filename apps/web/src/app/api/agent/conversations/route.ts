import { parseScopeKey, scopeKey } from "@stash/schema";
import { agentStore } from "@/agent-server/state";
import { record } from "@/agent-server/telemetry";
import { requestStoreScope } from "@/lib/auth/context";
import { apiRoute, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/agent/conversations";
export const GET = apiRoute(path, "GET", (req) => {
  const scope = parseScopeKey(new URL(req.url).searchParams.get("scope") ?? "");
  if (!scope) return Response.json({ error: "scope is required. Use ?scope=library or ?scope=canvas:<id>" }, { status: 400 });
  const owner = requestStoreScope(req), key = scopeKey(scope);
  const runs = record((log) => log.latestByScope(key), owner.workspaceId);
  return Response.json({ conversations: agentStore(owner).listConversations(key, 200).map((c) => ({ ...c, run: runs?.get(c.id) ?? null })) });
});
export const OPTIONS = scopedOptions(path);
