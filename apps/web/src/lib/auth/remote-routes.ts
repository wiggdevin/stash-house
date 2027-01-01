import { matchingPage, matchingRoute } from "./route-policy";

const prefix = (base: string, map: Record<string, string>) =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [base + k, v]));

export const remoteRouteDecisions: Record<string, string> = {
  ...prefix("/api/agent/", {
    attachments: "POST", "attachments/[id]": "DELETE", chat: "POST", "client-ack": "POST", "client-command": "!POST", "connect/companion": "!POST",
    "connect/download": "!GET", "connect/mcp": "!POST !GET !DELETE",
    connect: "!GET !POST", "conversations/[id]": "GET PATCH DELETE", conversations: "GET", history: "!GET",
    loop: "!POST", "loop/[id]/stop": "!POST", "loop/lock": "!POST", models: "GET", research: "!POST",
    telemetry: "!GET !POST", undo: "GET POST", view: "!POST",
  }),
  ...prefix("/api/motion/", { call: "!POST", models: "!GET", runs: "!POST", "runs/[id]": "!GET !DELETE",
    projects: "!GET !POST", "projects/[id]": "!GET", "projects/[id]/run": "!GET !POST !DELETE", "projects/[id]/edit": "!POST", "projects/[id]/undo": "!POST", "projects/[id]/restore": "!POST", "projects/[id]/media": "!POST", "projects/[id]/looks": "!POST !DELETE",
    "projects/[id]/versions/[revision]": "!GET", "projects/[id]/versions/[revision]/export": "!GET",
  }),
  ...prefix("/api/auth/", {
    "google/callback": "!GET", "google/start": "!GET", "invitations/accept": "!POST", "invitations/revoke": "!POST",
    invitations: "!POST", logout: "!POST", "memberships/leave": "!POST", memberships: "!GET", "memberships/remove": "!POST",
  }),
  ...prefix("/api/boards", { "/[id]/duplicate": "POST", "/[id]/merge": "POST", "/[id]/prefs": "GET PUT", "/[id]": "GET PATCH DELETE", "/reorder": "POST", "": "GET POST",
    "/smart": "POST", "/[id]/smart": "GET PATCH", "/[id]/smart/picks": "PUT", "/deletions": "POST", "/deletions/[id]/undo": "POST" }),
  ...prefix("/api/assistant/", {
    "boards/[id]": "!DELETE", boards: "!GET !POST", "image-queries": "!POST", "items/[id]": "!GET", "me/revoke": "!POST", me: "!GET", "pair/cancel": "!POST", "pair/decide": "!POST",
    "pair/poll": "!POST", "pair/start": "!POST", previews: "!POST", inspiration: "!POST", saves: "!POST", search: "!GET", "tokens/[id]/revoke": "!POST", tokens: "!GET",
  }),
  ...prefix("/api/ext/", {
    boards: "GET POST", "image-queries": "POST", "me/revoke": "POST", me: "GET", "pair/cancel": "POST", "pair/decide": "POST", "pair/poll": "POST",
    "pair/start": "POST", "saves/[id]/cover": "GET", "saves/recent": "GET", saves: "POST", "tokens/[id]/revoke": "POST", tokens: "GET",
  }),
  ...prefix("/api/generate", { "/[jobId]": "GET", "/estimate": "POST", "/options": "GET", "": "POST" }),
  ...prefix("/api/restyle", { "": "GET POST", "/[id]": "GET DELETE", "/[id]/start": "POST", "/[id]/retry": "POST" }),
  // Collect, look and save fetch only public https addresses, through the same guarded fetch as uploads/from-url.
  ...prefix("/api/inspiration", { "": "GET POST", "/[id]": "GET DELETE", "/[id]/[index]/save": "POST", "/[id]/[index]/thumb": "GET", "/[id]/taste": "GET" }),
  ...prefix("/api/items", { "/[id]/crop": "POST", "/[id]/doc": "GET", "/[id]/keep": "POST", "/[id]": "GET PATCH DELETE", "": "GET POST" }),
  ...prefix("/api/makes/[makeId]/", {
    "app/flow-sheet": "POST", "brand-kit": "POST", "clip/render": "POST GET DELETE", clip: "GET PUT", export: "POST",
    "motion/render": "POST GET DELETE", recipe: "POST", save: "POST", "site/build": "POST", "site/change": "POST",
    "site/duplicate": "POST", "site/edit": "POST", "site/export": "POST", "site/plan": "GET PUT", site: "GET",
    "site/section": "POST", "site/versions": "GET POST", "storyboard/animatic": "POST", "storyboard/sheet": "POST",
  }),
  "/api/makes/[makeId]": "GET PATCH DELETE", "/api/makes/ad-specs": "POST", "/api/makes": "GET POST",
  "/api/chrome": "GET PUT DELETE", "/api/components/[id]": "GET PATCH DELETE", "/api/components": "GET POST",
  "/api/facets": "GET", "/api/favorites/[itemId]": "PUT DELETE", "/api/favorites": "GET", "/api/fonts": "GET",
  "/api/inspo/components": "!POST", "/api/inspo/direction": "POST",
  "/api/insights/status": "GET", "/api/search/semantic": "GET",
  "/api/health": "!GET",
  "/api/inbox": "GET", "/api/inbox/dismiss": "POST", "/api/inbox/undismiss": "POST",
  "/api/picks": "GET POST PATCH DELETE",
  "/api/pills/[id]": "PATCH DELETE", "/api/pills": "GET POST",
  "/api/saves/[id]": "GET PATCH", "/api/saves": "GET POST DELETE", "/api/saves/batch": "POST",
  "/api/searches/recent": "GET POST DELETE", "/api/uploads": "POST", "/api/uploads/from-url": "POST", "/api/uploads/convert": "POST", "/api/image-queries": "POST",
  "/api/web-references/[setId]/[index]/save": "!POST", "/api/web-references/[setId]/[index]/thumb": "!GET",
  "/api/web-references/[setId]": "GET", "/api/web-references/search": "!POST",
  "/api/canvases/[canvasId]/sync-grant": "POST", "/api/canvases/[canvasId]": "PATCH DELETE", "/api/canvases": "POST GET",
  "/api/canvases/[canvasId]/restore": "POST",
  "/api/deleted-canvases": "GET",
  "/auth/accept": "!GET", "/auth/account": "!GET", "/auth/sign-in": "!GET",
  "/export/app-flow/[canvasId]/[makeId]": "!GET", "/export/font/[file]": "GET", "/export/frame/[canvasId]/[nodeId]": "GET",
  "/export/frame-motion/[canvasId]/[nodeId]": "!GET", "/export/storyboard/[canvasId]/[makeId]": "!GET",
  "/makes/site/[makeId]/[rev]/[[...path]]": "GET HEAD", "/media/library/[...path]": "GET HEAD", "/media/store/[...path]": "GET HEAD", "/media/motion/[workspace]/[user]/[expires]/[signature]/[file]": "!GET !HEAD",
  "/ingest/[...path]": "GET POST",
  "/design": "!GET",
  "/motion": "!GET", "/motion/[id]": "!GET",
  "/": "GET", "/b/[boardId]": "GET", "/boards": "GET", "/inbox": "GET", "/inspiration": "GET", "/inspiration/[id]": "GET", "/new": "GET", "/search": "GET", "/i/[itemId]": "GET",
  "/canvas": "GET", "/canvas/[canvasId]": "GET", "/agent-log": "!GET", "/connect-agents": "!GET",
  "/connect-assistant": "!GET", "/connect-extension": "GET", "/makes/site/[makeId]": "GET",
};
export const remoteModalDecisions: Record<string, "allow" | "deny"> = { "@modal/(.)i/[itemId]": "allow", "@modal/[...catchAll]": "allow", "@modal": "allow" };

export function remoteTemplateDecision(path: string, method: string): "allow" | "deny" | undefined {
  const verbs = remoteRouteDecisions[path]?.split(" ");
  if (!verbs) return;
  if (verbs.includes(method)) return "allow";
  if (verbs.includes("!" + method)) return "deny";
  if (method === "HEAD") return remoteTemplateDecision(path, "GET");
  if (method === "OPTIONS") return verbs.some((v) => !v.startsWith("!")) ? "allow" : "deny";
}

export function remoteRouteAllowed(path: string, method: string, canonical = false): boolean {
  if (canonical) return remoteTemplateDecision(path, method) === "allow";
  if (/^\/_next\/static\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|css|woff2?|ttf|png|svg|ico|map|json|avif|webp)$/.test(path) || path === "/favicon.ico") {
    return method === "GET" || method === "HEAD";
  }
  const template = matchingRoute(path) ?? matchingPage(path);
  return template !== undefined && remoteTemplateDecision(template, method) === "allow";
}
