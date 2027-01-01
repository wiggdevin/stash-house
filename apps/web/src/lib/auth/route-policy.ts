export type RoutePolicy = "auth" | "shared" | "self" | "owner" | "own" | "operator" | "signed" | "loopback" | "fenced-4" | "fenced-5" | "fenced-6";

const uniform = (policy: RoutePolicy, entries: Record<string, string>): Record<string, Partial<Record<string, RoutePolicy>>> =>
  Object.fromEntries(Object.entries(entries).map(([path, verbs]) => [path, Object.fromEntries(verbs.split(" ").map((v) => [v, policy]))]));
const prefix = (base: string, map: Record<string, string>) =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [base + k, v]));

export const routePolicies: Record<string, Partial<Record<string, RoutePolicy>>> = {
  ...uniform("operator", {
    "/api/agent/attachments": "POST", "/api/agent/attachments/[id]": "DELETE",
    "/api/agent/chat": "POST", "/api/agent/client-ack": "POST", "/api/agent/client-command": "POST",
    "/api/agent/conversations/[id]": "GET PATCH DELETE", "/api/agent/history": "GET",
    "/api/agent/loop": "POST", "/api/agent/loop/[id]/stop": "POST", "/api/agent/loop/lock": "POST",
    "/api/agent/conversations": "GET", "/api/agent/models": "GET", "/api/agent/research": "POST",
    "/api/agent/undo": "GET POST", "/api/agent/view": "POST",
    "/api/inspo/components": "POST", "/api/web-references/[setId]/[index]/save": "POST",
    "/api/motion/call": "POST", "/api/motion/models": "GET", "/api/motion/runs": "POST", "/api/motion/runs/[id]": "GET DELETE",
    ...prefix("/api/motion/projects", {
      "": "GET POST", "/[id]": "GET", "/[id]/run": "GET POST DELETE", "/[id]/edit": "POST", "/[id]/undo": "POST", "/[id]/restore": "POST", "/[id]/media": "POST", "/[id]/looks": "POST DELETE",
      "/[id]/versions/[revision]": "GET", "/[id]/versions/[revision]/export": "GET",
    }),
    "/api/web-references/[setId]/[index]/thumb": "GET", "/api/web-references/search": "POST",
  }),
  // Opened by a signature in the address instead of a session (signed-media.ts).
  ...uniform("signed", { "/media/motion/[workspace]/[user]/[expires]/[signature]/[file]": "GET HEAD" }),
  // Asked on this machine by the switch tool, with sign-in on too (local-health.ts). No session opens it.
  ...uniform("loopback", { "/api/health": "GET" }),
  ...uniform("auth", {
    ...prefix("/api/auth/", {
      "google/callback": "GET", "google/start": "GET", "invitations/accept": "POST", "invitations/revoke": "POST",
      invitations: "POST", logout: "POST", "memberships/leave": "POST", memberships: "GET", "memberships/remove": "POST",
    }),
    "/auth/accept": "GET", "/auth/account": "GET", "/auth/sign-in": "GET",
  }),
  ...uniform("fenced-4", {
    "/api/generate/[jobId]": "GET", "/api/generate/estimate": "POST", "/api/generate/options": "GET", "/api/generate": "POST",
    "/api/restyle": "GET POST", "/api/restyle/[id]": "GET DELETE", "/api/restyle/[id]/start": "POST", "/api/restyle/[id]/retry": "POST",
  }),
  ...uniform("fenced-5", {
    ...prefix("/api/agent/connect", { "/companion": "POST", "/download": "GET", "/mcp": "POST GET DELETE", "": "GET POST" }),
    ...prefix("/api/assistant/", {
      "boards/[id]": "DELETE", boards: "GET POST", "image-queries": "POST", "items/[id]": "GET", "me/revoke": "POST", me: "GET", "pair/cancel": "POST", "pair/decide": "POST",
      "pair/poll": "POST", "pair/start": "POST", previews: "POST", inspiration: "POST", saves: "POST", search: "GET", "tokens/[id]/revoke": "POST", tokens: "GET",
    }),
    ...prefix("/api/ext/", {
      boards: "GET POST", "image-queries": "POST", "me/revoke": "POST", me: "GET", "pair/cancel": "POST", "pair/decide": "POST", "pair/poll": "POST",
      "pair/start": "POST", "saves/[id]/cover": "GET", "saves/recent": "GET", saves: "POST", "tokens/[id]/revoke": "POST", tokens: "GET",
    }),
  }),
  ...uniform("fenced-6", {
    ...prefix("/api/makes/[makeId]/", {
      "app/flow-sheet": "POST", "brand-kit": "POST", "clip/render": "POST GET DELETE", clip: "GET PUT", export: "POST",
      "motion/render": "POST GET DELETE", recipe: "POST", save: "POST", "site/build": "POST", "site/change": "POST",
      "site/duplicate": "POST", "site/edit": "POST", "site/export": "POST", "site/plan": "GET PUT", site: "GET",
      "site/section": "POST", "site/versions": "GET POST", "storyboard/animatic": "POST", "storyboard/sheet": "POST",
    }),
    "/api/makes/ad-specs": "POST",
    ...prefix("/export/", {
      "app-flow/[canvasId]/[makeId]": "GET", "font/[file]": "GET", "frame/[canvasId]/[nodeId]": "GET",
      "frame-motion/[canvasId]/[nodeId]": "GET", "storyboard/[canvasId]/[makeId]": "GET",
    }),
    "/makes/site/[makeId]/[rev]/[[...path]]": "GET HEAD",
  }),
  ...uniform("shared", {
    "/api/boards/[id]/duplicate": "POST", "/api/boards/reorder": "POST", "/api/boards": "GET POST",
    "/api/chrome": "GET PUT DELETE", "/api/components": "GET POST", "/api/facets": "GET", "/api/fonts": "GET",
    "/api/insights/status": "GET", "/api/search/semantic": "GET",
    "/api/boards/smart": "POST", "/api/boards/[id]/smart": "GET PATCH", "/api/boards/[id]/smart/picks": "PUT",
    "/api/inbox": "GET", "/api/inbox/dismiss": "POST", "/api/inbox/undismiss": "POST",
    "/api/inspo/direction": "POST", "/api/items/[id]/crop": "POST", "/api/items/[id]/doc": "GET", "/api/items/[id]/keep": "POST", "/api/items": "GET POST",
    "/api/makes": "GET POST", "/api/picks": "GET POST PATCH DELETE", "/api/saves/[id]": "GET PATCH",
    "/api/uploads": "POST", "/api/uploads/from-url": "POST", "/api/uploads/convert": "POST", "/api/image-queries": "POST",
    "/media/library/[...path]": "GET HEAD", "/media/store/[...path]": "GET HEAD",
    "/api/canvases/[canvasId]/sync-grant": "POST", "/api/canvases": "POST GET", "/ingest/[...path]": "GET POST",
  }),
  ...uniform("self", {
    "/api/boards/[id]/prefs": "GET PUT", "/api/favorites/[itemId]": "PUT DELETE", "/api/favorites": "GET",
    "/api/pills/[id]": "PATCH DELETE", "/api/pills": "GET POST", "/api/searches/recent": "GET POST DELETE", "/api/web-references/[setId]": "GET",
    ...prefix("/api/inspiration", { "": "GET POST", "/[id]": "GET DELETE", "/[id]/[index]/save": "POST", "/[id]/[index]/thumb": "GET", "/[id]/taste": "GET" }),
  }),
  ...uniform("owner", { "/api/agent/telemetry": "GET POST", "/api/boards/[id]/merge": "POST", "/api/boards/deletions": "POST", "/api/boards/deletions/[id]/undo": "POST" }),
  "/api/boards/[id]": { GET: "shared", PATCH: "shared", DELETE: "owner" },
  "/api/canvases/[canvasId]": { PATCH: "shared", DELETE: "owner" },
  "/api/canvases/[canvasId]/restore": { POST: "owner" },
  "/api/deleted-canvases": { GET: "owner" },
  "/api/components/[id]": { GET: "shared", PATCH: "shared", DELETE: "owner" },
  "/api/items/[id]": { GET: "shared", PATCH: "shared", DELETE: "owner" },
  "/api/makes/[makeId]": { GET: "shared", PATCH: "shared", DELETE: "owner" },
  "/api/saves": { GET: "shared", POST: "shared", DELETE: "own" },
  "/api/saves/batch": { POST: "own" },
};

export const pagePolicies: Record<string, RoutePolicy> = {
  "/design": "self",
  "/motion": "operator", "/motion/[id]": "operator",
  "/": "shared", "/b/[boardId]": "shared", "/boards": "shared", "/inbox": "shared", "/inspiration": "self", "/inspiration/[id]": "self", "/new": "shared", "/search": "shared",
  "/i/[itemId]": "shared", "/canvas": "shared", "/canvas/[canvasId]": "shared", "/agent-log": "owner",
  "/connect-agents": "fenced-5", "/connect-assistant": "fenced-5", "/connect-extension": "fenced-5", "/makes/site/[makeId]": "fenced-6",
};
export const modalPolicies: Record<string, RoutePolicy> = { "@modal/(.)i/[itemId]": "shared", "@modal/[...catchAll]": "shared", "@modal": "shared" };
export const metadataPolicies: Record<string, RoutePolicy> = {
  "(library)/(browse)/b/[boardId]/page.tsx": "shared", "(library)/(browse)/boards/page.tsx": "shared",
  "(library)/(browse)/inbox/page.tsx": "shared", "(library)/(browse)/inspiration/page.tsx": "self", "(library)/(browse)/inspiration/[id]/page.tsx": "self", "(library)/(browse)/search/page.tsx": "shared", "(library)/i/[itemId]/page.tsx": "shared",
  "layout.tsx": "shared", "makes/site/[makeId]/page.tsx": "fenced-6",
};

export function policyForMethod(path: string, method: string): RoutePolicy | undefined {
  const methods = routePolicies[path];
  if (!methods) return undefined;
  if (method === "OPTIONS") return Object.values(methods).find((p) => p?.startsWith("fenced")) ?? Object.values(methods)[0];
  return methods[method] ?? (method === "HEAD" ? methods.GET : undefined);
}

function matches(pattern: string, path: string): boolean {
  const parts = pattern.split("/"), actual = path.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.startsWith("[[...")) return true;
    if (part.startsWith("[...")) return i < actual.length;
    if (part.startsWith("[")) { if (!actual[i]) return false; }
    else if (part !== actual[i]) return false;
  }
  return parts.length === actual.length;
}

export const matchingRoute = (path: string) => Object.keys(routePolicies).find((p) => p === path) ?? Object.keys(routePolicies).find((p) => matches(p, path));
export const matchingPage = (path: string) => Object.keys(pagePolicies).find((p) => p === path) ?? Object.keys(pagePolicies).find((p) => matches(p, path));
export function pathPolicy(path: string, method: string): RoutePolicy | undefined {
  const route = matchingRoute(path);
  if (route) return policyForMethod(route, method) ?? policyForMethod(route, "OPTIONS");
  const page = matchingPage(path);
  return page ? pagePolicies[page] : undefined;
}
