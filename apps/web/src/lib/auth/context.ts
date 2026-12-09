import { RequestScopeError } from "./errors";
export { RequestScopeError } from "./errors";
import { createHash, timingSafeEqual } from "node:crypto";
import { ensurePersonalOwner, getIdentityStore, listWorkspaceMemberships, isBoundOperator, PERSONAL_WORKSPACE_ID, readAuthSession, type AuthSession } from "@stash/data";
import type { RequestContext, StoreScope, WorkspaceRole } from "@stash/schema";
import { publicHostAllowed, readAuthConfig } from "./config";
import { resolveRunContext, runMarked } from "./run-context";
import { isLoopbackHost } from "@/library/server/http";

export const SESSION_COOKIE = "__Host-stash_session";
export const FLOW_COOKIE = "__Host-stash_google_flow";

/** Reject ambiguous duplicate cookies; the raw token never leaves this server boundary. */
export function cookieValue(req: Request, name: string): string | null {
  const matches = (req.headers.get("cookie") ?? "").split(";").map(s => s.trim()).filter(s => s.startsWith(name + "="));
  return matches.length === 1 ? matches[0]!.slice(name.length + 1) : null;
}

export function requestSession(req: Request): AuthSession | null {
  if(runMarked(req)||req.headers.has("authorization"))return null;
  const token = cookieValue(req, SESSION_COOKIE);
  return token ? readAuthSession(getIdentityStore(), token) : null;
}

export function actorMemberships(session: AuthSession) {
  return listWorkspaceMemberships(getIdentityStore(), session.userId);
}

export type ContextResult = { ok: true; context: RequestContext } | { ok: false; status: 401 | 403 };

export const WORKSPACE_HEADER = "x-stash-workspace";
export const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export type RoleScope = StoreScope & { readonly role: WorkspaceRole };

export function workspacePath(pathname: string): {workspaceId: string; path: string} | null {
  const match = /^(\/api)?\/w\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!match || !WORKSPACE_ID.test(match[2]!)) return null;
  const path = match[3] || "/";
  // Reserve the two URL namespaces; auth and framework internals never have a workspace prefix.
  if (/^\/(?:api|auth|_next|w)(?:\/|$)/.test(path)) return null;
  return {workspaceId: match[2]!, path: (match[1] ?? "") + path};
}

/** Only the proxy resolves the public URL. No ambient membership fallback. */
export function resolveRequestContext(req: Request, pathname = new URL(req.url).pathname): ContextResult {
  return resolveWorkspace(req, workspacePath(pathname)?.workspaceId);
}

function resolveWorkspace(req: Request, workspaceId: string | undefined): ContextResult {
  const cfg = readAuthConfig();
  if (cfg.mode !== "google") return {ok:false,status:403};
  if (runMarked(req)) {
    const context=resolveRunContext(req,cfg);
    return context ? {ok:true,context} : {ok:false,status:403};
  }
  if (!publicHostAllowed(req, cfg) || req.headers.has("authorization")) return { ok: false, status: 403 };
  const session = requestSession(req);
  if (!session) return { ok: false, status: 401 };
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers.get("origin") !== cfg.origin) {
    return {ok: false, status: 403};
  }
  if (!workspaceId || !WORKSPACE_ID.test(workspaceId)) return {ok: false, status: 403};
  const membership = actorMemberships(session).find(m => m.workspaceId === workspaceId);
  if (!membership) return { ok: false, status: 403 };
  return { ok: true, context: Object.freeze({
    userId: session.userId, workspaceId: membership.workspaceId, role: membership.role,
    credentialKind: "session", sessionId: session.id,
  }) };
}

/** Re-resolve the actor in the workspace selected by the verified routing boundary. */
export function requestStoreScope(req: Request): RoleScope {
  if (readAuthConfig().mode === "open") {
    const host = req.headers.get("host");
    if (host !== null) {
      try {
        if (host.includes("@") || !isLoopbackHost(new URL(`http://${host}`).hostname.toLowerCase())) {
          throw new RequestScopeError(403);
        }
      } catch { throw new RequestScopeError(403); }
    }
    return Object.freeze({...ensurePersonalOwner(getIdentityStore()), role: "owner"});
  }
  const resolved = {context:requestContext(req)};
  return Object.freeze({ workspaceId: resolved.context.workspaceId, userId: resolved.context.userId, role: resolved.context.role });
}

export function operatorAllowed(scope: RoleScope): boolean {
  return scope.role === "owner" && scope.workspaceId === PERSONAL_WORKSPACE_ID &&
    isBoundOperator(getIdentityStore(), scope.userId);
}

/** Session-bound synchronizer proof, derived from the high-entropy session cookie rather than persisted in clear. */
export function csrfToken(req: Request): string {
  return createHash("sha256").update("stash:csrf:").update(cookieValue(req, SESSION_COOKIE) ?? "").digest("base64url");
}

export function csrfMatches(req: Request, supplied: unknown): boolean {
  const expected = csrfToken(req);
  return typeof supplied === "string" && supplied.length === expected.length &&
    Buffer.byteLength(supplied) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

/** Independently authorize the handler's request, including the private operation. */
export function requestContext(req:Request):RequestContext {
  const result=resolveWorkspace(req,req.headers.get(WORKSPACE_HEADER)??undefined);
  if(!result.ok)throw new RequestScopeError(result.status);
  return result.context;
}
