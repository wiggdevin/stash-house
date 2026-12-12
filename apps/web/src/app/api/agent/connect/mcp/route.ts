import { scopedRoute, scopedSyncRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { remoteMcp } from "@stash/agent/remote";
import { beginMcp, CONNECT_TOOLS } from "@/agent-server/connect/broker";
import { OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES } from "@stash/doc";
import { connectGuard,connectError } from "@/agent-server/connect/http";
import { readJson } from "@/library/server/http";
export const dynamic="force-dynamic";
export const runtime="nodejs";
function port(raw:string|undefined,fallback:number){const n=raw===undefined?fallback:Number(raw);if(!Number.isInteger(n)||n<1||n>65535)throw Error("Invalid local port");return n;}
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
      return await remoteMcp(req,body,{
        api:`http://127.0.0.1:${port(process.env.STASH_WEB_PORT,5340)}/api`,sync:`ws://127.0.0.1:${port(process.env.STASH_SYNC_PORT,5341)}`,
        scope:connection.scope,agentName:name,runId:name,allowGeneration:false,maxGenerations:0,maxRemovals:0,maxCardCanvasBytes:OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES,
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
