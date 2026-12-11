import { headers } from "next/headers";
import { forbidden, unauthorized } from "next/navigation";
import { requestStoreScope,operatorAllowed, RequestScopeError } from "./context";
import {readAuthConfig} from "./config";
import type {AgentCapabilities} from "@/agent-ui/capabilities";
import { enforcePolicy } from "./route-boundary";
import type { RoutePolicy } from "./route-policy";
import type { RoleScope } from "./context";

/** Server pages use the same request resolver; Next's auth interrupts preserve the actual HTTP status. */
export async function pageStoreScope(policy: RoutePolicy = "shared"): Promise<RoleScope> {
  try {
    const req = new Request("http://localhost", { headers: await headers() });
    enforcePolicy(req, policy);
    return requestStoreScope(req);
  } catch (e) {
    if (e instanceof RequestScopeError) {
      if (e.status === 403) forbidden();
      unauthorized();
    }
    throw e;
  }
}

export async function pageAgentCapabilities(scope?:RoleScope):Promise<AgentCapabilities>{
  const actor = scope ?? await pageStoreScope();
  const actorKey = JSON.stringify([actor.workspaceId, actor.userId]);
  if (readAuthConfig().mode === "open") return { agent: true, generation: true, authorityKey: null, openActorKey: actorKey };
  return { agent: operatorAllowed(actor), generation: false, authorityKey: actorKey };
}
