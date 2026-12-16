import { scopedRoute, scopedSyncRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { remoteMcp, reviewMcp, setupMcp } from "@stash/agent/remote";
import { connectionAccess } from "@/agent-server/connect/access";
import { beginMcp, ConnectError, CANVAS_MCP_SITE_TOOLS, CONNECT_TOOLS } from "@/agent-server/connect/broker";
import { beginReviewMcp, findReviewGrant } from "@/agent-server/connect/review-grants";
import { beginSetupMcp, findSetupGrant } from "@/agent-server/connect/setup-grants";
import { OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES } from "@stash/doc";
import { ADD_ELEMENTS_TEXT_MAX, isLoopbackHost } from "@stash/schema";
import { connectGuard,connectError } from "@/agent-server/connect/http";
import { liveReaderFor, liveWaitOf, waitForLive } from "@/agent-server/connect/live-owner";
import { findObserver, observerRequest } from "@/agent-server/connect/observer";
import { readJson } from "@/library/server/http";
export const dynamic="force-dynamic";
export const runtime="nodejs";

/**
 * The largest add_elements text a client may send, at 6 bytes per UTF-16 unit (a client may escape each one as
 * \uXXXX), plus 64 KiB for the rest of the body (audit 2026-12-15).
 */
const MAX_BODY = ADD_ELEMENTS_TEXT_MAX * 6 + 64 * 1024;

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

function noStore(res:Response):Response {
  const headers=new Headers(res.headers); headers.set("cache-control","no-store");
  return new Response(res.body,{status:res.status,statusText:res.statusText,headers});
}

async function POST(req:Request) {
  const blocked=connectGuard(req); if(blocked)return blocked;
  try {
    const body=await readJson(req,MAX_BODY);
    // Clients use individual JSON-RPC messages, not batches. SDK validates the arguments.
    if(!body || typeof body!=="object" || Array.isArray(body))return Response.json({error:"Bad MCP request"},{status:400});
    const method=(body as {method?:unknown}).method;
    // A review invitation reaches only its own two tools: no connection, canvas peer, loopback API or sync URL.
    const access=findReviewGrant(req);
    if(access){
      const {release,handlers}=await beginReviewMcp(req,access,method==="tools/call");
      try{return noStore(await reviewMcp(req,body,handlers));}finally{release();}
    }
    // A setup invitation reaches only setup_workspace for its one approved request: no canvas peer, API or sync URL.
    const setup=findSetupGrant(req);
    if(setup){
      const {release,handlers}=await beginSetupMcp(req,setup,method==="tools/call");
      try{return noStore(await setupMcp(req,body,handlers));}finally{release();}
    }
    // A read-only observer reaches only its own one-tool server: no connection FIFO, canvas lock or Connect tools.
    const observer=findObserver(req);
    if(observer)return noStore(await observerRequest(req,body,observer,()=>({api:resolveApiBase(),sync:resolveSyncUrl(true)})));
    // A live canvas wait happens here, before the connection queue and canvas lock; beginMcp then authorizes again.
    const wait=liveWaitOf(body);
    const waited=wait?await waitForLive(req,wait):false;
    const {connection,release}=await beginMcp(req,method==="tools/call",waited);
    try {
      const name="byoa."+connection.id;
      const api=resolveApiBase();
      const sync=resolveSyncUrl(connection.scope.type==="canvas");
      return noStore(await remoteMcp(req,body,{
        api,sync,
        scope:connection.scope,agentName:name,runId:name,allowGeneration:false,maxGenerations:0,maxRemovals:0,maxCardCanvasBytes:OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES,outsideAgent:true,
        context:{surface:connection.scope.type==="canvas"?"canvas":"library",selectedNodeIds:[],itemIds:[]},
        tools:new Set([...CONNECT_TOOLS,
          ...(connection.kind === "mcp" && connection.scope.type === "canvas" ? CANVAS_MCP_SITE_TOOLS : []),
          ...(connection.seeImages ? ["view_frame", "view_items"] as const : [])]),maxCalls:1,
      },connection.budget,liveReaderFor(req,connection),connectionAccess(req,connection,api)));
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
