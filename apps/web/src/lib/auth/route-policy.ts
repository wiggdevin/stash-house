/** HTTP surface inventory. HEAD inherits GET. OPTIONS inherits GET/first policy unless the route is fenced.
 * The wrapper enforces the policy in each handler; the proxy routes and denies disabled surfaces.
 */
export type RoutePolicy = "auth" | "shared" | "self" | "owner" | "own" | "operator" | "fenced-4" | "fenced-5" | "fenced-6";
export const routePolicies: Record<string, Partial<Record<string, RoutePolicy>>> = {
  "/api/agent/chat": {POST: "operator"},
  "/api/agent/connect/companion": {POST: "fenced-5"},
  "/api/agent/connect/download": {GET: "fenced-5"},
  "/api/agent/connect/mcp": {POST: "fenced-5", GET: "fenced-5", DELETE: "fenced-5"},
  "/api/agent/connect": {GET: "fenced-5", POST: "fenced-5"},
  "/api/agent/conversations/[id]": {GET: "operator", PATCH: "operator", DELETE: "operator"},
  "/api/agent/history": {GET: "operator"},
  "/api/agent/loop": {POST: "operator"},
  "/api/agent/loop/[id]/stop": {POST: "operator"},
  "/api/agent/loop/lock": {POST: "operator"},
  "/api/agent/conversations": {GET: "operator"},
  "/api/agent/models": {GET: "operator"},
  "/api/agent/telemetry": {GET: "owner", POST: "owner"},
  "/api/agent/view": {POST: "operator"},
  "/api/auth/google/callback": {GET: "auth"},
  "/api/auth/google/start": {GET: "auth"},
  "/api/auth/invitations/accept": {POST: "auth"},
  "/api/auth/invitations/revoke": {POST: "auth"},
  "/api/auth/invitations": {POST: "auth"},
  "/api/auth/logout": {POST: "auth"},
  "/api/auth/memberships/leave": {POST: "auth"},
  "/api/auth/memberships": {GET: "auth"},
  "/api/boards/[id]/duplicate": {POST: "shared"},
  "/api/boards/[id]/merge": {POST: "owner"},
  "/api/boards/[id]/prefs": {GET: "self", PUT: "self"},
  "/api/boards/[id]": {GET: "shared", PATCH: "shared", DELETE: "owner"},
  "/api/boards": {GET: "shared", POST: "shared"},
  "/api/assistant/boards": {GET: "fenced-5"},
  "/api/assistant/items/[id]": {GET: "fenced-5"},
  "/api/assistant/me/revoke": {POST: "fenced-5"},
  "/api/assistant/me": {GET: "fenced-5"},
  "/api/assistant/pair/cancel": {POST: "fenced-5"},
  "/api/assistant/pair/decide": {POST: "fenced-5"},
  "/api/assistant/pair/poll": {POST: "fenced-5"},
  "/api/assistant/pair/start": {POST: "fenced-5"},
  "/api/assistant/saves": {POST: "fenced-5"},
  "/api/assistant/search": {GET: "fenced-5"},
  "/api/assistant/tokens/[id]/revoke": {POST: "fenced-5"},
  "/api/assistant/tokens": {GET: "fenced-5"},
  "/api/ext/boards": {GET: "fenced-5", POST: "fenced-5"},
  "/api/ext/me/revoke": {POST: "fenced-5"},
  "/api/ext/me": {GET: "fenced-5"},
  "/api/ext/pair/cancel": {POST: "fenced-5"},
  "/api/ext/pair/decide": {POST: "fenced-5"},
  "/api/ext/pair/poll": {POST: "fenced-5"},
  "/api/ext/pair/start": {POST: "fenced-5"},
  "/api/ext/saves/[id]/cover": {GET: "fenced-5"},
  "/api/ext/saves/recent": {GET: "fenced-5"},
  "/api/ext/saves": {POST: "fenced-5"},
  "/api/ext/tokens/[id]/revoke": {POST: "fenced-5"},
  "/api/ext/tokens": {GET: "fenced-5"},
  "/api/facets": {GET: "shared"},
  "/api/favorites/[itemId]": {PUT: "self", DELETE: "self"},
  "/api/favorites": {GET: "self"},
  "/api/fonts": {GET: "shared"},
  "/api/generate/[jobId]": {GET: "fenced-4"},
  "/api/generate/estimate": {POST: "fenced-4"},
  "/api/generate/options": {GET: "fenced-4"},
  "/api/generate": {POST: "fenced-4"},
  "/api/inspo/components": {POST: "operator"},
  "/api/inspo/direction": {POST: "shared"},
  "/api/items/[id]/crop": {POST: "shared"},
  "/api/items/[id]/doc": {GET: "shared"},
  "/api/items/[id]": {GET: "shared", PATCH: "shared", DELETE: "owner"},
  "/api/items": {GET: "shared", POST: "shared"},
  "/api/makes/[makeId]/app/flow-sheet": {POST: "fenced-6"},
  "/api/makes/[makeId]/brand-kit": {POST: "fenced-6"},
  "/api/makes/[makeId]/clip/render": {POST: "fenced-6", GET: "fenced-6", DELETE: "fenced-6"},
  "/api/makes/[makeId]/clip": {GET: "fenced-6", PUT: "fenced-6"},
  "/api/makes/[makeId]/export": {POST: "fenced-6"},
  "/api/makes/[makeId]/motion/render": {POST: "fenced-6", GET: "fenced-6", DELETE: "fenced-6"},
  "/api/makes/[makeId]/recipe": {POST: "fenced-6"},
  "/api/makes/[makeId]": {GET: "shared", PATCH: "shared", DELETE: "owner"},
  "/api/makes/[makeId]/save": {POST: "fenced-6"},
  "/api/makes/[makeId]/site/build": {POST: "fenced-6"},
  "/api/makes/[makeId]/site/change": {POST: "fenced-6"},
  "/api/makes/[makeId]/site/duplicate": {POST: "fenced-6"},
  "/api/makes/[makeId]/site/edit": {POST: "fenced-6"},
  "/api/makes/[makeId]/site/export": {POST: "fenced-6"},
  "/api/makes/[makeId]/site/plan": {GET: "fenced-6", PUT: "fenced-6"},
  "/api/makes/[makeId]/site": {GET: "fenced-6"},
  "/api/makes/[makeId]/site/section": {POST: "fenced-6"},
  "/api/makes/[makeId]/site/versions": {GET: "fenced-6", POST: "fenced-6"},
  "/api/makes/[makeId]/storyboard/animatic": {POST: "fenced-6"},
  "/api/makes/[makeId]/storyboard/sheet": {POST: "fenced-6"},
  "/api/makes/ad-specs": {POST: "fenced-6"},
  "/api/makes": {GET: "shared", POST: "shared"},
  "/api/pills/[id]": {PATCH: "self", DELETE: "self"},
  "/api/pills": {GET: "self", POST: "self"},
  "/api/saves/[id]": {GET: "shared", PATCH: "shared"},
  "/api/saves": {GET: "shared", POST: "shared", DELETE: "own"},
  "/api/saves/batch": {POST: "own"},
  "/api/searches/recent": {GET: "self", POST: "self", DELETE: "self"},
  "/api/uploads": {POST: "shared"},
  "/api/uploads/from-url": {POST: "shared"},
  "/api/web-references/[setId]/[index]/save": {POST: "operator"},
  "/api/web-references/[setId]/[index]/thumb": {GET: "operator"},
  "/api/web-references/[setId]": {GET: "self"},
  "/api/web-references/search": {POST: "operator"},
  "/auth/accept": {GET: "auth"},
  "/auth/account": {GET: "auth"},
  "/auth/sign-in": {GET: "auth"},
  "/export/app-flow/[canvasId]/[makeId]": {GET: "fenced-6"},
  "/export/font/[file]": {GET: "fenced-6"},
  "/export/frame/[canvasId]/[nodeId]": {GET: "fenced-6"},
  "/export/frame-motion/[canvasId]/[nodeId]": {GET: "fenced-6"},
  "/export/storyboard/[canvasId]/[makeId]": {GET: "fenced-6"},
  "/makes/site/[makeId]/[rev]/[[...path]]": {GET: "fenced-6", HEAD: "fenced-6"},
  "/media/library/[...path]": {GET: "shared", HEAD: "shared"},
  "/media/store/[...path]": {GET: "shared", HEAD: "shared"},
  "/api/auth/memberships/remove": {POST: "auth"},
  "/api/canvases/[canvasId]/sync-grant": {POST: "shared"},
  "/api/canvases/[canvasId]": {DELETE: "owner"},
  "/api/canvases": {POST: "shared", GET: "shared"},
  // First-party PostHog ingest (N7): whoever may open a page may send its usage events. 404 while telemetry is off.
  "/ingest/[...path]": {GET: "shared", POST: "shared"},
};
export const pagePolicies: Record<string, RoutePolicy> = {
  "/": "shared",
  "/b/[boardId]": "shared",
  "/boards": "shared",
  "/new": "shared",
  "/search": "shared",
  "/i/[itemId]": "shared",
  "/canvas": "shared",
  "/canvas/[canvasId]": "shared",
  "/agent-log": "owner",
  "/connect-agents": "fenced-5",
  "/connect-assistant": "fenced-5",
  "/connect-extension": "fenced-5",
  "/makes/site/[makeId]": "fenced-6",
};
export const modalPolicies: Record<string, RoutePolicy> = {
  "@modal/(.)i/[itemId]": "shared", "@modal/[...catchAll]": "shared", "@modal": "shared",
};
export const operatorFamilies = [
  "/api/agent/chat", "/api/agent/view", "/api/agent/history", "/api/agent/models", "/api/agent/conversations",
  "/api/agent/conversations/[id]", "/api/agent/loop", "/api/agent/loop/[id]/stop", "/api/agent/loop/lock", "/api/generate", "/api/generate/estimate", "/api/generate/[jobId]",
  "/api/inspo/components", "/api/web-references/search", "/api/web-references/[setId]/[index]/thumb",
  "/api/web-references/[setId]/[index]/save",
] as const;

export function policyForMethod(path: string, method: string): RoutePolicy | undefined {
  const methods = routePolicies[path];
  if (!methods) return undefined;
  if (method === "OPTIONS") {
    // OPTIONS has no resource capability, but must not disclose anything about fenced families.
    return Object.values(methods).find(p => p?.startsWith("fenced")) ?? Object.values(methods)[0];
  }
  return methods[method] ?? (method === "HEAD" ? methods.GET : undefined);
}

function matches(pattern: string, path: string): boolean {
  const parts = pattern.split("/"), actual = path.split("/");
  for (let i=0; i<parts.length; i++) {
    const part=parts[i]!;
    if (part.startsWith("[[...")) return true;
    if (part.startsWith("[...")) return i<actual.length;
    if (part.startsWith("[")) { if (!actual[i]) return false; }
    else if (part !== actual[i]) return false;
  }
  return parts.length === actual.length;
}

export function matchingRoute(path: string): string | undefined {
  return Object.keys(routePolicies).find(p => p === path) ?? Object.keys(routePolicies).find(p => matches(p,path));
}

export function matchingPage(path: string): string | undefined {
  return Object.keys(pagePolicies).find(p => p === path) ?? Object.keys(pagePolicies).find(p => matches(p,path));
}

export function pathPolicy(path: string, method: string): RoutePolicy | undefined {
  const route = matchingRoute(path);
  if (route) return policyForMethod(route, method) ?? policyForMethod(route, "OPTIONS");
  const page = matchingPage(path);
  return page ? pagePolicies[page] : undefined;
}

export const metadataPolicies: Record<string, RoutePolicy> = {
  "(library)/(browse)/b/[boardId]/page.tsx": "shared",
  "(library)/(browse)/boards/page.tsx": "shared",
  "(library)/(browse)/search/page.tsx": "shared",
  "(library)/i/[itemId]/page.tsx": "shared",
  "layout.tsx": "shared",
  "makes/site/[makeId]/page.tsx": "fenced-6",
};
export const immutableAssetPolicy = "public asset" as const;
