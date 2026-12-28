/** All paths pass through this routing boundary. Handlers independently authorize. */
import { NextResponse, type NextRequest } from "next/server";
import { loopbackHostHeader } from "@stash/schema";
import { remoteWebProblem } from "@/lib/auth/remote-open";
import { publicHostAllowed, readAuthConfig } from "@/lib/auth/config";
import { actorMemberships, requestSession, resolveRequestContext, workspacePath, WORKSPACE_HEADER } from "@/lib/auth/context";
import { runMarked, runOnlyPath } from "@/lib/auth/run-context";
import { operatorAllowed } from "@/lib/auth/context";
import { HEALTH_PATH, localHealthCheck } from "@/lib/auth/local-health";
import { matchingPage, pathPolicy } from "@/lib/auth/route-policy";
import { readSignedMedia } from "@/lib/auth/signed-media";

export function hostAllowed(host: string | null): boolean {
  return loopbackHostHeader(host);
}

function privateResponse(res: NextResponse): NextResponse {
  res.headers.set("cache-control", "private, no-store");
  return res;
}
const denied = (status: 401 | 403) => privateResponse(NextResponse.json({
  error: status === 401 ? "authentication required" : "forbidden",
}, {status}));
const safe = (method: string) => ["GET", "HEAD"].includes(method);
const dataPath = (path: string) => /^\/(?:api|media|export|_next)(?:\/|$)/.test(path);
const staticAsset = (path: string) => /^\/_next\/static\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|css|woff2?|ttf|png|svg|ico)$/.test(path);

function framePage(res: NextResponse, path: string): NextResponse {
  if (path === "/connect-extension" || path.startsWith("/connect-extension/") || path === "/connect-assistant" || path.startsWith("/connect-assistant/")) {
    res.headers.set("content-security-policy", "frame-ancestors 'none'");
    res.headers.set("x-frame-options", "DENY");
  } else if (matchingPage(path)) {
    res.headers.set("content-security-policy", "frame-ancestors 'self'");
    res.headers.set("x-frame-options", "SAMEORIGIN");
  }
  return res;
}

export function proxy(req: NextRequest): NextResponse {
  const cfg = readAuthConfig();
  const headers = new Headers(req.headers);
  headers.delete(WORKSPACE_HEADER);
  const path = req.nextUrl.pathname;
  if (cfg.mode === "google") {
    if (runMarked(req)) {
      const result=resolveRequestContext(req);
      if(!result.ok || result.context.credentialKind!=="run")return denied(403);
      return privateResponse(NextResponse.next({request:{headers}}));
    }
    // A rewrite, not next(): Next cuts a ".rsc" ending off the path before this check sees it, and next() would go on to
    // that other address. A rewrite can only reach the health route, which checks the address as it was sent.
    if (localHealthCheck(req)) return privateResponse(NextResponse.rewrite(new URL(HEALTH_PATH, req.url), {request:{headers}}));
    if (!publicHostAllowed(req, cfg)) return denied(403);
    if (pathPolicy(path, req.method) === "auth") return privateResponse(NextResponse.next({request:{headers}}));
    if (safe(req.method) && staticAsset(path)) return NextResponse.next({request:{headers}});
    const scoped = workspacePath(path);
    // No session: the signature in the address is the permission, for this one file. The route checks it again.
    if (scoped && pathPolicy(scoped.path, req.method) === "signed") {
      if (!safe(req.method) || readSignedMedia(scoped.path)?.scope.workspaceId !== scoped.workspaceId) return denied(403);
      headers.delete("cookie");
      const target = new URL(req.url);
      target.pathname = scoped.path;
      return privateResponse(NextResponse.rewrite(target, {request:{headers}}));
    }
    const session = requestSession(req);
    if (!session) {
      if (safe(req.method) && !dataPath(scoped?.path ?? path)) return privateResponse(NextResponse.redirect(cfg.origin + "/auth/sign-in", 303));
      return denied(401);
    }
    if (!scoped) {
      if (dataPath(path) || path.startsWith("/w") || path.startsWith("/auth") || !safe(req.method)) return denied(403);
      const memberships = actorMemberships(session);
      if (memberships.length === 0) return denied(403);
      const target = memberships.length === 1 ? "/w/" + memberships[0]!.workspaceId : "/auth/account";
      return privateResponse(NextResponse.redirect(cfg.origin + target, 303));
    }
    const result = resolveRequestContext(req);
    if (!result.ok) return denied(result.status);
    const policy = pathPolicy(scoped.path, req.method);
    if (!policy || policy === "auth" || policy === "loopback" || policy.startsWith("fenced") || runOnlyPath(scoped.path)) return denied(403);
    if (policy==="operator" && !operatorAllowed(result.context))return denied(403);
    headers.set(WORKSPACE_HEADER, result.context.workspaceId);
    const target = new URL(req.url);
    target.pathname = scoped.path;
    return framePage(privateResponse(NextResponse.rewrite(target, {request:{headers}})), scoped.path);
  }
  if (remoteWebProblem(req, cfg.remote ?? {}, path)) {
    if (!cfg.remote?.host || req.headers.get("host") !== cfg.remote.host) return new NextResponse("forbidden: host is not loopback", {status:403});
    return denied(403);
  }
  return framePage(NextResponse.next({request:{headers}}),path);
}
