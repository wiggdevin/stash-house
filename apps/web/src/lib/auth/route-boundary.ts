import { isStoreAccessError, storeAccessMessage } from "@stash/data";
import { AGENT_RUN_HEADER } from "@/agent-server/errors";
import { holdRunActivity } from "@/agent-server/state";
import { readAuthConfig } from "./config";
import { operatorAllowed, requestContext } from "./context";
import { isRequestScopeError, requestScopeMessage, RequestScopeError } from "./errors";
import { remoteWebProblem } from "./remote-open";
import { policyForMethod, routePolicies, type RoutePolicy } from "./route-policy";
import { runOnlyPath, runOperation } from "./run-context";

export function enforcePolicy(req: Request, policy: RoutePolicy | undefined, path?: string, method?: string) {
  const cfg = readAuthConfig();
  if (cfg.mode === "open") {
    if (remoteWebProblem(req, cfg.remote ?? {}, path ?? new URL(req.url).pathname, path !== undefined)) throw new RequestScopeError(403);
    return;
  }
  const scope = requestContext(req);
  if (scope.credentialKind === "run") {
    const op = runOperation(req);
    if (!op || op.route !== path || op.method !== method) throw new RequestScopeError(403);
  } else if (scope.credentialKind === "session") {
    if (runOnlyPath(path ?? new URL(req.url).pathname)) throw new RequestScopeError(403);
  } else throw new RequestScopeError(403);
  if (!policy || policy === "loopback" || policy.startsWith("fenced") || (policy === "owner" && scope.role !== "owner") || (policy === "operator" && !operatorAllowed(scope))) throw new RequestScopeError(403);
}

const responseForError = (e: unknown): Response => {
  if (isRequestScopeError(e)) return Response.json({ error: requestScopeMessage(e.status) }, { status: e.status });
  if (isStoreAccessError(e)) return Response.json({ error: storeAccessMessage(e.status) }, { status: e.status });
  throw e;
};
const finish = (res: Response): Response => { if (readAuthConfig().mode === "google") res.headers.set("cache-control", "private, no-store"); return res; };

export const scopedRoute = <A extends unknown[]>(path: string, method: string, handler: (req: Request, ...args: A) => Response | Promise<Response>) =>
  async (req: Request, ...args: A): Promise<Response> => {
    let release: (() => void) | undefined;
    try {
      enforcePolicy(req, policyForMethod(path, method), path, method);
      release = holdRunActivity(req.headers.get(AGENT_RUN_HEADER));
      return finish(await handler(req, ...args));
    } catch (e) { return finish(responseForError(e)); }
    finally { release?.(); }
  };

export const scopedSyncRoute = <A extends unknown[]>(path: string, method: string, handler: (req: Request, ...args: A) => Response) =>
  (req: Request, ...args: A): Response => {
    try { enforcePolicy(req, policyForMethod(path, method), path, method); return finish(handler(req, ...args)); }
    catch (e) { return finish(responseForError(e)); }
  };

export const scopedOptions = (path: string) => scopedRoute(path, "OPTIONS", () => {
  const methods = new Set(Object.keys(routePolicies[path] ?? {}));
  if (methods.has("GET")) methods.add("HEAD");
  methods.add("OPTIONS");
  return new Response(null, { status: 204, headers: { Allow: [...methods].sort().join(", ") } });
});
