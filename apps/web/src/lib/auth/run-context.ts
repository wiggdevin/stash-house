import type { RunContext } from "@stash/schema";
import { getIdentityStore, verifyAgentRun } from "@stash/data";
import type { GoogleAuthConfig } from "./config";

const seg = "[A-Za-z0-9_.:%-]+", grantPath = /^\/api\/canvases\/([A-Za-z0-9_-]{1,128})\/sync-grant$/;
const operations: { method: string; pattern: RegExp; route: string; tools?: string[] }[] = [
  { method: "GET", pattern: /^\/api\/items$/, route: "/api/items", tools: ["search_library", "get_board"] },
  { method: "GET", pattern: new RegExp(`^/api/items/${seg}$`), route: "/api/items/[id]", tools: ["get_item", "place_item", "get_selection"] },
  { method: "GET", pattern: new RegExp(`^/api/items/${seg}/doc$`), route: "/api/items/[id]/doc", tools: ["get_item"] },
  { method: "GET", pattern: /^\/api\/boards$/, route: "/api/boards", tools: ["list_boards"] },
  { method: "GET", pattern: new RegExp(`^/api/boards/${seg}$`), route: "/api/boards/[id]", tools: ["get_board"] },
  { method: "POST", pattern: /^\/api\/agent\/view$/, route: "/api/agent/view", tools: ["view_items"] },
  { method: "GET", pattern: /^\/api\/agent\/history$/, route: "/api/agent/history", tools: ["get_canvas_history"] },
  { method: "POST", pattern: /^\/api\/web-references\/search$/, route: "/api/web-references/search", tools: ["search_web_references"] },
  { method: "POST", pattern: grantPath, route: "/api/canvases/[canvasId]/sync-grant" },
  // Records the run's own canvas removal or edit for its receipt; the route refuses every other body from a run.
  { method: "POST", pattern: /^\/api\/agent\/undo$/, route: "/api/agent/undo", tools: ["remove_nodes", "set_text", "set_style", "move_nodes", "resize_node", "place_item", "add_text", "add_layer", "add_shape", "add_elements"] },
];
const ITEM_QUERY = new Set(["q", "kind", "board", "favorite", "limit", "cursor", "sort", "agent", "similarTo"]), HIST_QUERY = new Set(["threadId"]);

export const runMarked = (req: Request) => req.headers.has("x-stash-agent-run") || req.headers.has("x-stash-agent-credential");
export const runOnlyPath = (path: string) => path === "/api/agent/view" || path === "/api/agent/history" || path === "/api/web-references/search";

export function runOperation(req: Request) {
  const url = new URL(req.url), op = operations.find((o) => o.method === req.method && o.pattern.test(url.pathname));
  if (!op) return;
  const allowed = op.route === "/api/items" ? ITEM_QUERY : op.route === "/api/agent/history" ? HIST_QUERY : null, seen = new Set<string>();
  for (const k of url.searchParams.keys()) { if (!allowed?.has(k) || seen.has(k)) return; seen.add(k); }
  return op;
}

export function resolveRunContext(req: Request, cfg: GoogleAuthConfig): RunContext | null {
  try {
    const host = "127.0.0.1:" + cfg.webPort, h = req.headers;
    if (h.get("host") !== host || ["cookie", "origin", "authorization", "x-stash-workspace", "forwarded"].some((n) => h.has(n))) return null;
    const fwd: Record<string, string> = { "x-forwarded-host": host, "x-forwarded-port": cfg.webPort, "x-forwarded-proto": "http", "x-forwarded-for": "127.0.0.1" };
    let sawFwd = false;
    for (const name of h.keys()) {
      if (name.startsWith("sec-fetch-") || name.startsWith("tailscale-")) return null;
      if (name.startsWith("x-forwarded-")) { sawFwd = true; if (h.get(name) !== fwd[name]) return null; }
    }
    if (sawFwd && Object.keys(fwd).some((n) => h.get(n) !== fwd[n])) return null;
    const op = runOperation(req), id = h.get("x-stash-agent-run"), token = h.get("x-stash-agent-credential");
    const actor = op && id && token ? verifyAgentRun(getIdentityStore(), id, token) : null;
    if (!op || !actor?.sessionId || (op.tools && !op.tools.some((n) => actor.tools.includes(n)))) return null;
    const url = new URL(req.url);
    if (op.route === "/api/items" && url.searchParams.has("similarTo") && !actor.tools.includes("search_library")) return null;
    if (op.pattern === grantPath && grantPath.exec(url.pathname)?.[1] !== actor.canvasId) return null;
    return Object.freeze({ ...actor, tools: [...actor.tools], sessionId: actor.sessionId, credentialKind: "run", role: "owner" });
  } catch { return null; }
}
