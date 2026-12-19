import { matchingPage, matchingRoute } from "./route-policy";

/** Remote-open method inventory. A ! marks a reviewed denial. Unlisted routes or methods are denied.
 * HEAD follows GET; OPTIONS has no resource capability and follows the route's explicit methods.
 * Adding an endpoint or verb requires an explicit decision here and passes route-coverage.test. */
export const remoteRouteDecisions: Record<string, string> = {
  "/api/agent/chat": "POST",
  "/api/agent/connect/companion": "!POST",
  "/api/agent/connect/download": "!GET",
  "/api/agent/connect/mcp": "!POST !GET !DELETE",
  "/api/agent/connect": "!GET !POST",
  "/api/agent/conversations/[id]": "GET PATCH DELETE",
  "/api/agent/conversations": "GET",
  "/api/agent/history": "!GET",
  "/api/agent/loop": "!POST",
  "/api/agent/loop/[id]/stop": "!POST",
  "/api/agent/loop/lock": "!POST",
  "/api/agent/models": "GET",
  "/api/agent/telemetry": "!GET !POST",
  "/api/agent/view": "!POST",
  "/api/auth/google/callback": "!GET",
  "/api/auth/google/start": "!GET",
  "/api/auth/invitations/accept": "!POST",
  "/api/auth/invitations/revoke": "!POST",
  "/api/auth/invitations": "!POST",
  "/api/auth/logout": "!POST",
  "/api/auth/memberships/leave": "!POST",
  "/api/auth/memberships": "!GET",
  "/api/boards/[id]/duplicate": "POST",
  "/api/boards/[id]/merge": "POST",
  "/api/boards/[id]/prefs": "GET PUT",
  "/api/boards/[id]": "GET PATCH DELETE",
  "/api/boards": "GET POST",
  // Assistant library connection (Spec 3A, D9): loopback only. Reviewed denials on the remote open host.
  "/api/assistant/boards": "!GET",
  "/api/assistant/items/[id]": "!GET",
  "/api/assistant/me/revoke": "!POST",
  "/api/assistant/me": "!GET",
  "/api/assistant/pair/cancel": "!POST",
  "/api/assistant/pair/decide": "!POST",
  "/api/assistant/pair/poll": "!POST",
  "/api/assistant/pair/start": "!POST",
  "/api/assistant/saves": "!POST",
  "/api/assistant/search": "!GET",
  "/api/assistant/tokens/[id]/revoke": "!POST",
  "/api/assistant/tokens": "!GET",
  "/api/ext/boards": "GET POST",
  "/api/ext/me/revoke": "POST",
  "/api/ext/me": "GET",
  "/api/ext/pair/cancel": "POST",
  "/api/ext/pair/decide": "POST",
  "/api/ext/pair/poll": "POST",
  "/api/ext/pair/start": "POST",
  "/api/ext/saves/[id]/cover": "GET",
  "/api/ext/saves/recent": "GET",
  "/api/ext/saves": "POST",
  "/api/ext/tokens/[id]/revoke": "POST",
  "/api/ext/tokens": "GET",
  "/api/facets": "GET",
  "/api/favorites/[itemId]": "PUT DELETE",
  "/api/favorites": "GET",
  "/api/fonts": "GET",
  "/api/generate/[jobId]": "GET",
  "/api/generate/estimate": "POST",
  "/api/generate/options": "GET",
  "/api/generate": "POST",
  "/api/inspo/components": "!POST",
  "/api/inspo/direction": "POST",
  "/api/items/[id]/crop": "POST",
  "/api/items/[id]/doc": "GET",
  "/api/items/[id]": "GET PATCH DELETE",
  "/api/items": "GET POST",
  "/api/makes/[makeId]/app/flow-sheet": "POST",
  "/api/makes/[makeId]/brand-kit": "POST",
  "/api/makes/[makeId]/clip/render": "POST GET DELETE",
  "/api/makes/[makeId]/clip": "GET PUT",
  "/api/makes/[makeId]/export": "POST",
  "/api/makes/[makeId]/motion/render": "POST GET DELETE",
  "/api/makes/[makeId]/recipe": "POST",
  "/api/makes/[makeId]": "GET PATCH DELETE",
  "/api/makes/[makeId]/save": "POST",
  "/api/makes/[makeId]/site/build": "POST",
  "/api/makes/[makeId]/site/change": "POST",
  "/api/makes/[makeId]/site/duplicate": "POST",
  "/api/makes/[makeId]/site/edit": "POST",
  "/api/makes/[makeId]/site/export": "POST",
  "/api/makes/[makeId]/site/plan": "GET PUT",
  "/api/makes/[makeId]/site": "GET",
  "/api/makes/[makeId]/site/section": "POST",
  "/api/makes/[makeId]/site/versions": "GET POST",
  "/api/makes/[makeId]/storyboard/animatic": "POST",
  "/api/makes/[makeId]/storyboard/sheet": "POST",
  "/api/makes/ad-specs": "POST",
  "/api/makes": "GET POST",
  "/api/pills/[id]": "PATCH DELETE",
  "/api/pills": "GET POST",
  "/api/saves/[id]": "GET PATCH",
  "/api/saves": "GET POST DELETE",
  "/api/saves/batch": "POST",
  "/api/searches/recent": "GET POST DELETE",
  "/api/uploads": "POST",
  "/api/uploads/from-url": "POST",
  "/api/web-references/[setId]/[index]/save": "!POST",
  "/api/web-references/[setId]/[index]/thumb": "!GET",
  "/api/web-references/[setId]": "GET",
  "/api/web-references/search": "!POST",
  "/auth/accept": "!GET",
  "/auth/account": "!GET",
  "/auth/sign-in": "!GET",
  // Only this machine's own renderer loads the sheet pages (CONTRACT: loopback only).
  "/export/app-flow/[canvasId]/[makeId]": "!GET",
  "/export/font/[file]": "GET",
  "/export/frame/[canvasId]/[nodeId]": "GET",
  // Only this machine's own renderer loads it, for an observer tool that is loopback only.
  "/export/frame-motion/[canvasId]/[nodeId]": "!GET",
  "/export/storyboard/[canvasId]/[makeId]": "!GET",
  "/makes/site/[makeId]/[rev]/[[...path]]": "GET HEAD",
  "/media/library/[...path]": "GET HEAD",
  "/media/store/[...path]": "GET HEAD",
  "/api/auth/memberships/remove": "!POST",
  "/api/canvases/[canvasId]/sync-grant": "POST",
  "/api/canvases/[canvasId]": "DELETE",
  "/api/canvases": "POST GET",
  // Telemetry ingest: a remote teammate's browser can reach PostHog only through this route. The proxy still
  // requires the remote host and, on POST, the remote Origin.
  "/ingest/[...path]": "GET POST",
  "/": "GET",
  "/b/[boardId]": "GET",
  "/boards": "GET",
  "/new": "GET",
  "/search": "GET",
  "/i/[itemId]": "GET",
  "/canvas": "GET",
  "/canvas/[canvasId]": "GET",
  "/agent-log": "!GET",
  "/connect-agents": "!GET",
  "/connect-assistant": "!GET",
  "/connect-extension": "GET",
  "/makes/site/[makeId]": "GET",
};
export const remoteModalDecisions: Record<string, "allow" | "deny"> = {
  "@modal/(.)i/[itemId]": "allow", "@modal/[...catchAll]": "allow", "@modal": "allow",
};

export function remoteTemplateDecision(path: string, method: string): "allow" | "deny" | undefined {
  const verbs = remoteRouteDecisions[path]?.split(" ");
  if (!verbs) return;
  if (verbs.includes(method)) return "allow";
  if (verbs.includes("!" + method)) return "deny";
  if (method === "HEAD") return remoteTemplateDecision(path,"GET");
  if (method === "OPTIONS") return verbs.some(v => !v.startsWith("!")) ? "allow" : "deny";
}

export function remoteRouteAllowed(path: string, method: string, canonical = false): boolean {
  // Scoped handlers know their declared template: do not fall back to a different dynamic route.
  if (canonical) return remoteTemplateDecision(path,method) === "allow";
  // Only the framework's immutable build assets and favicon, on safe reads.
  if (/^\/_next\/static\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|css|woff2?|ttf|png|svg|ico|map|json|avif|webp)$/.test(path) || path === "/favicon.ico") {
    return method === "GET" || method === "HEAD";
  }
  const template = matchingRoute(path) ?? matchingPage(path);
  return template !== undefined && remoteTemplateDecision(template,method) === "allow";
}
