import { isStoreAccessError, storeAccessMessage } from "@stash/data";
import { readAuthConfig } from "./config";
import { remoteWebProblem } from "./remote-open";
import { operatorAllowed, requestContext } from "./context";
import { runOnlyPath, runOperation } from "./run-context";
import { isRequestScopeError, requestScopeMessage, RequestScopeError } from "./errors";
import { policyForMethod, routePolicies, type RoutePolicy } from "./route-policy";
import { AGENT_RUN_HEADER } from "@/agent-server/errors";
import { holdRunActivity } from "@/agent-server/state";

export function enforcePolicy(req: Request, policy: RoutePolicy | undefined, path?:string, method?:string) {
  const cfg = readAuthConfig();
  if (cfg.mode === "open") {
    if (remoteWebProblem(req,cfg.remote ?? {},path ?? new URL(req.url).pathname,path !== undefined)) throw new RequestScopeError(403);
    return;
  }
  const scope = requestContext(req);
  if(scope.credentialKind==="run"){
    const op=runOperation(req);
    if(!op || op.route!==path || op.method!==method)throw new RequestScopeError(403);
  } else if(scope.credentialKind==="session"){
    if(runOnlyPath(path??new URL(req.url).pathname))throw new RequestScopeError(403);
  } else throw new RequestScopeError(403);
  if (!policy || policy.startsWith("fenced")) throw new RequestScopeError(403);
  if (policy === "owner" && scope.role !== "owner") throw new RequestScopeError(403);
  if (policy === "operator" && !operatorAllowed(scope)) throw new RequestScopeError(403);
}

function responseForError(e: unknown): Response {
  if (isRequestScopeError(e)) return Response.json({error: requestScopeMessage(e.status)}, {status: e.status});
  if (isStoreAccessError(e)) return Response.json({error: storeAccessMessage(e.status)}, {status: e.status});
  throw e;
}
function finish(response: Response): Response {
  if (readAuthConfig().mode === "google") response.headers.set("cache-control", "private, no-store");
  return response;
}
export function scopedRoute<A extends unknown[]>(path: string, method: string, handler: (req: Request, ...args: A) => Response | Promise<Response>) {
  return async (req: Request, ...args: A): Promise<Response> => {
    let release: (() => void) | undefined;
    try {
      enforcePolicy(req, policyForMethod(path, method),path,method);
      // A request of a live chat run is activity: the run is not cut as idle while its handler works (fixback D item 8).
      release = holdRunActivity(req.headers.get(AGENT_RUN_HEADER));
      return finish(await handler(req, ...args));
    } catch (e) { return finish(responseForError(e)); }
    finally { release?.(); }
  };
}
export function scopedSyncRoute<A extends unknown[]>(path: string, method: string, handler: (req: Request, ...args: A) => Response) {
  return (req: Request, ...args: A): Response => {
    try {
      enforcePolicy(req, policyForMethod(path, method),path,method);
      return finish(handler(req, ...args));
    } catch (e) { return finish(responseForError(e)); }
  };
}

export function scopedOptions(path: string) {
  return scopedRoute(path, "OPTIONS", () => {
    const methods = new Set(Object.keys(routePolicies[path] ?? {}));
    if (methods.has("GET")) methods.add("HEAD");
    methods.add("OPTIONS");
    return new Response(null, {status: 204, headers: {Allow: [...methods].sort().join(", ")}});
  });
}
