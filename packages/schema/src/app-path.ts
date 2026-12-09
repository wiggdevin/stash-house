import type { StoreScope } from "./auth";

/** Browser callers derive workspace from the address, never from a cookie. Server callers pass the verified scope. */
export function appPath(path: string, scope?: Pick<StoreScope,"workspaceId">): string {
  if (!path.startsWith("/") || path.startsWith("//") || /^\/(?:api\/)?(?:auth|w)(?:\/|$)/.test(path) || path.startsWith("/_next/")) return path;
  const browser = (globalThis as {window?:{location:{pathname:string}}}).window;
  const workspace = scope
    ? (browser || process.env.STASH_AUTH_MODE === "google" ? scope.workspaceId : undefined)
    : browser ? /^\/w\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(browser.location.pathname)?.[1] : undefined;
  if (!workspace || !/^[A-Za-z0-9_-]{1,128}$/.test(workspace)) return path;
  return path.startsWith("/api/") ? "/api/w/" + workspace + path.slice(4)
    : "/w/" + workspace + (path === "/" ? "" : path);
}
export const unscopedPath = (pathname: string) => pathname.replace(/^\/w\/[A-Za-z0-9_-]+(?=\/|$)/,"") || "/";
