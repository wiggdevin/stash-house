import { scopedRoute, scopedSyncRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { remoteMcp } from "@stash/agent/remote";
import { beginMcp, ConnectError, CONNECT_TOOLS } from "@/agent-server/connect/broker";
import { OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES } from "@stash/doc";
import { isLoopbackHost } from "@stash/schema";
import { connectGuard,connectError } from "@/agent-server/connect/http";
import { readJson } from "@/library/server/http";
export const dynamic="force-dynamic";
export const runtime="nodejs";

function parsePort(raw: string): number {
  if (!/^[1-9][0-9]{0,4}$/.test(raw)) throw new ConnectError(500, "Invalid local port");
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new ConnectError(500, "Invalid local port");
  return n;
}

function resolveApiBase(): string {
  const rawPort = process.env.STASH_WEB_PORT?.trim();
  if (!rawPort) throw new ConnectError(500, "STASH_WEB_PORT is not configured");
  return `http://127.0.0.1:${parsePort(rawPort)}/api`;
}

function parseLoopbackWs(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new ConnectError(500, "Canvas sync URL must be a valid loopback ws:// or wss:// URL"); }
  if ((u.protocol !== "ws:" && u.protocol !== "wss:") || !isLoopbackHost(u.hostname) || u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== "/")) {
    throw new ConnectError(500, "Canvas sync URL must be a loopback ws:// or wss:// URL");
  }
  if (u.port) parsePort(u.port);
  return `${u.protocol}//${u.host}`;
}

function resolveSyncUrl(needSync: boolean): string {
  if (!needSync) return "";
  const rawPort = process.env.STASH_SYNC_PORT?.trim();
  if (rawPort) return `ws://127.0.0.1:${parsePort(rawPort)}`;
  const rawUrl = process.env.STASH_SYNC_URL?.trim() || process.env.NEXT_PUBLIC_STASH_SYNC_URL?.trim();
  if (rawUrl) return parseLoopbackWs(rawUrl);
  throw new ConnectError(500, "Canvas sync URL is not configured; set STASH_SYNC_URL or STASH_SYNC_PORT");
}

async function POST(req:Request) {
  const blocked=connectGuard(req); if(blocked)return blocked;
  try {
    const body=await readJson(req,65536);
    // Clients use individual JSON-RPC messages, not batches. SDK validates the arguments.
    if(!body || typeof body!=="object" || Array.isArray(body))return Response.json({error:"Bad MCP request"},{status:400});
    const method=(body as {method?:unknown}).method;
    const {connection,release}=await beginMcp(req,method==="tools/call");
    try {
      const name="byoa."+connection.id;
      const api=resolveApiBase();
      const sync=resolveSyncUrl(connection.scope.type==="canvas");
      return await remoteMcp(req,body,{
        api,sync,
        scope:connection.scope,agentName:name,runId:name,allowGeneration:false,maxGenerations:0,maxRemovals:0,maxCardCanvasBytes:OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES,outsideAgent:true,
        context:{surface:connection.scope.type==="canvas"?"canvas":"library",selectedNodeIds:[],itemIds:[]},
        tools:new Set(CONNECT_TOOLS),maxCalls:1,
      },connection.budget);
    }finally{release();}
  }catch(e){return connectError(e);}
}
const GET=()=>new Response(null,{status:405,headers:{Allow:"POST"}});
const DELETE=GET;

const scopedPOST = scopedRoute("/api/agent/connect/mcp", "POST", POST);
export { scopedPOST as POST };

const scopedGET = scopedSyncRoute("/api/agent/connect/mcp", "GET", GET);
export { scopedGET as GET };

const scopedDELETE = scopedSyncRoute("/api/agent/connect/mcp", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/agent/connect/mcp");
