import { createHash, timingSafeEqual } from "node:crypto";
import { ensurePersonalOwner, getIdentityStore, isBoundOperator, listWorkspaceMemberships, PERSONAL_WORKSPACE_ID, readAuthSession, type AuthSession } from "@stash/data";
import type { RequestContext, StoreScope, WorkspaceRole } from "@stash/schema";
import { publicHostAllowed, readAuthConfig } from "./config";
import { RequestScopeError } from "./errors";
import { remoteWebProblem } from "./remote-open";
import { resolveRunContext, runMarked } from "./run-context";

export { isRequestScopeError, requestScopeMessage, RequestScopeError } from "./errors";
export const SESSION_COOKIE = "__Host-stash_session", FLOW_COOKIE = "__Host-stash_google_flow", WORKSPACE_HEADER = "x-stash-workspace";
const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export type RoleScope = StoreScope & { readonly role: WorkspaceRole };
type ContextResult = { ok: true; context: RequestContext } | { ok: false; status: 401 | 403 };

export function cookieValue(req: Request, name: string): string | null {
  const m = (req.headers.get("cookie") ?? "").split(";").map((s) => s.trim()).filter((s) => s.startsWith(name + "="));
  return m.length === 1 ? m[0]!.slice(name.length + 1) : null;
}
export function requestSession(req: Request): AuthSession | null {
  if (runMarked(req) || req.headers.has("authorization")) return null;
  const token = cookieValue(req, SESSION_COOKIE);
  return token ? readAuthSession(getIdentityStore(), token) : null;
}
export const actorMemberships = (session: AuthSession) => listWorkspaceMemberships(getIdentityStore(), session.userId);
export function workspacePath(pathname: string): { workspaceId: string; path: string } | null {
  const m = /^(\/api)?\/w\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!m || !WORKSPACE_ID.test(m[2]!)) return null;
  const path = m[3] || "/";
  return /^\/(?:api|auth|_next|w)(?:\/|$)/.test(path) ? null : { workspaceId: m[2]!, path: (m[1] ?? "") + path };
}

function resolveWorkspace(req: Request, workspaceId: string | undefined): ContextResult {
  const cfg = readAuthConfig();
  if (cfg.mode !== "google") return { ok: false, status: 403 };
  if (runMarked(req)) { const context = resolveRunContext(req, cfg); return context ? { ok: true, context } : { ok: false, status: 403 }; }
  if (!publicHostAllowed(req, cfg) || req.headers.has("authorization")) return { ok: false, status: 403 };
  const session = requestSession(req);
  if (!session) return { ok: false, status: 401 };
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers.get("origin") !== cfg.origin) return { ok: false, status: 403 };
  const m = workspaceId && WORKSPACE_ID.test(workspaceId) ? actorMemberships(session).find((x) => x.workspaceId === workspaceId) : undefined;
  return m ? { ok: true, context: Object.freeze({ userId: session.userId, workspaceId: m.workspaceId, role: m.role, credentialKind: "session", sessionId: session.id }) } : { ok: false, status: 403 };
}
export const resolveRequestContext = (req: Request, pathname = new URL(req.url).pathname): ContextResult => resolveWorkspace(req, workspacePath(pathname)?.workspaceId);
export function requestStoreScope(req: Request): RoleScope {
  const cfg = readAuthConfig();
  if (cfg.mode === "open") {
    if (remoteWebProblem(req, cfg.remote ?? {})) throw new RequestScopeError(403);
    return Object.freeze({ ...ensurePersonalOwner(getIdentityStore()), role: "owner" });
  }
  const { workspaceId, userId, role } = requestContext(req);
  return Object.freeze({ workspaceId, userId, role });
}
export const operatorAllowed = (scope: RoleScope) => scope.role === "owner" && scope.workspaceId === PERSONAL_WORKSPACE_ID && isBoundOperator(getIdentityStore(), scope.userId);
export const csrfToken = (req: Request) => createHash("sha256").update("stash:csrf:").update(cookieValue(req, SESSION_COOKIE) ?? "").digest("base64url");
export function csrfMatches(req: Request, supplied: unknown): boolean {
  const expected = csrfToken(req);
  return typeof supplied === "string" && supplied.length === expected.length && Buffer.byteLength(supplied) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}
export function requestContext(req: Request): RequestContext {
  const result = resolveWorkspace(req, req.headers.get(WORKSPACE_HEADER) ?? undefined);
  if (!result.ok) throw new RequestScopeError(result.status);
  return result.context;
}
