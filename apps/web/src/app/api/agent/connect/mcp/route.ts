import { remoteMcp, reviewMcp, setupMcp } from "@stash/agent/remote";
import { OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES } from "@stash/doc";
import { ADD_ELEMENTS_TEXT_MAX, isLoopbackHost } from "@stash/schema";
import { connectionAccess } from "@/agent-server/connect/access";
import { beginMcp, CANVAS_MCP_SITE_TOOLS, CONNECT_TOOLS, ConnectError } from "@/agent-server/connect/broker";
import { connectError, connectGuard } from "@/agent-server/connect/http";
import { liveReaderFor, liveWaitOf, waitForLive } from "@/agent-server/connect/live-owner";
import { findObserver, observerRequest } from "@/agent-server/connect/observer";
import { beginReviewMcp, findReviewGrant } from "@/agent-server/connect/review-grants";
import { beginSetupMcp, findSetupGrant } from "@/agent-server/connect/setup-grants";
import { scopedOptions, scopedRoute, scopedSyncRoute } from "@/lib/auth/route-boundary";
import { readJson } from "@/library/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const path = "/api/agent/connect/mcp", MAX_BODY = ADD_ELEMENTS_TEXT_MAX * 6 + 64 * 1024;
const parsePort = (raw: string) => {
  const n = Number(raw);
  if (!/^[1-9][0-9]{0,4}$/.test(raw) || !Number.isInteger(n) || n < 1 || n > 65535) throw new ConnectError(500, "Invalid local port");
  return n;
};
const resolveApiBase = () => {
  const raw = process.env.STASH_WEB_PORT?.trim();
  if (!raw) throw new ConnectError(500, "STASH_WEB_PORT is not configured");
  return `http://127.0.0.1:${parsePort(raw)}/api`;
};
function resolveSyncUrl(needSync: boolean): string {
  if (!needSync) return "";
  const rawPort = process.env.STASH_SYNC_PORT?.trim();
  if (rawPort) return `ws://127.0.0.1:${parsePort(rawPort)}`;
  const raw = process.env.STASH_SYNC_URL?.trim() || process.env.NEXT_PUBLIC_STASH_SYNC_URL?.trim();
  if (!raw) throw new ConnectError(500, "Canvas sync URL is not configured; set STASH_SYNC_URL or STASH_SYNC_PORT");
  let u: URL;
  try { u = new URL(raw); } catch { throw new ConnectError(500, "Canvas sync URL must be a valid loopback ws:// or wss:// URL"); }
  if ((u.protocol !== "ws:" && u.protocol !== "wss:") || !isLoopbackHost(u.hostname) || u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== "/")) {
    throw new ConnectError(500, "Canvas sync URL must be a loopback ws:// or wss:// URL");
  }
  if (u.port) parsePort(u.port);
  return `${u.protocol}//${u.host}`;
}
const noStore = (res: Response) => { const h = new Headers(res.headers); h.set("cache-control", "no-store"); return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h }); };

export const POST = scopedRoute(path, "POST", async (req: Request) => {
  const blocked = connectGuard(req);
  if (blocked) return blocked;
  try {
    const body = await readJson(req, MAX_BODY);
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "Bad MCP request" }, { status: 400 });
    const isCall = (body as { method?: unknown }).method === "tools/call";
    const access = findReviewGrant(req);
    if (access) { const { release, handlers } = await beginReviewMcp(req, access, isCall); try { return noStore(await reviewMcp(req, body, handlers)); } finally { release(); } }
    const setup = findSetupGrant(req);
    if (setup) { const { release, handlers } = await beginSetupMcp(req, setup, isCall); try { return noStore(await setupMcp(req, body, handlers)); } finally { release(); } }
    const observer = findObserver(req);
    if (observer) return noStore(await observerRequest(req, body, observer, () => ({ api: resolveApiBase(), sync: resolveSyncUrl(true) })));
    const wait = liveWaitOf(body), { connection, release } = await beginMcp(req, isCall, wait ? await waitForLive(req, wait) : false);
    try {
      const name = "byoa." + connection.id, api = resolveApiBase(), isCanvas = connection.scope.type === "canvas";
      return noStore(await remoteMcp(req, body, {
        api, sync: resolveSyncUrl(isCanvas), scope: connection.scope, agentName: name, runId: name, allowGeneration: false, maxGenerations: 0, maxRemovals: 0,
        maxCardCanvasBytes: OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES, outsideAgent: true, maxCalls: 1,
        context: { surface: isCanvas ? "canvas" : "library", selectedNodeIds: [], itemIds: [] },
        tools: new Set([...CONNECT_TOOLS, ...(connection.kind === "mcp" && isCanvas ? CANVAS_MCP_SITE_TOOLS : []), ...(connection.seeImages ? ["view_frame", "view_items"] as const : [])]),
      }, connection.budget, liveReaderFor(req, connection), connectionAccess(req, connection, api)));
    } finally { release(); }
  } catch (e) { return connectError(e); }
});
const notAllowed = () => new Response(null, { status: 405, headers: { Allow: "POST" } });
export const GET = scopedSyncRoute(path, "GET", notAllowed);
export const DELETE = scopedSyncRoute(path, "DELETE", notAllowed);
export const OPTIONS = scopedOptions(path);
