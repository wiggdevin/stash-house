import { headers } from "next/headers";
import { forbidden, unauthorized } from "next/navigation";
import type { AgentCapabilities } from "@/agent-ui/capabilities";
import { readAuthConfig } from "./config";
import { isRequestScopeError, operatorAllowed, requestStoreScope, type RoleScope } from "./context";
import { enforcePolicy } from "./route-boundary";
import type { RoutePolicy } from "./route-policy";

export async function pageStoreScope(policy: RoutePolicy = "shared"): Promise<RoleScope> {
  try {
    const req = new Request("http://localhost", { headers: await headers() });
    enforcePolicy(req, policy);
    return requestStoreScope(req);
  } catch (e) {
    if (isRequestScopeError(e)) { if (e.status === 403) forbidden(); unauthorized(); }
    throw e;
  }
}

export async function pageAgentCapabilities(scope?: RoleScope): Promise<AgentCapabilities> {
  const actor = scope ?? (await pageStoreScope());
  const actorKey = JSON.stringify([actor.workspaceId, actor.userId]);
  return readAuthConfig().mode === "open"
    ? { agent: true, generation: true, authorityKey: null, openActorKey: actorKey }
    : { agent: operatorAllowed(actor), generation: false, authorityKey: actorKey };
}
