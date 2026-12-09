/**
 * stash MCP stdio server (owner: Agent-A). `claude -p --strict-mcp-config` starts it through bin/stash-mcp.mjs.
 * Registers AGENT_ACTIVE_TOOL_NAMES (AGENT_TOOL_NAMES minus AGENT_TOOLS_PENDING) under server name AGENT_MCP_NAME (canvas tools only in canvas scope).
 * Port of morphic-studio-clone agent/src/mcp.ts.
 * In canvas scope it joins the canvas as a Hocuspocus peer (peer.ts) before serving, so canvas tools read a synced
 * doc and every write is flushed to the sync server before the tool answers.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AGENT_ACTIVE_TOOL_NAMES, AGENT_MCP_NAME, AGENT_TOOL_INPUTS, CANVAS_READ_TOOLS, CANVAS_WRITE_TOOLS, type AgentToolName } from "@stash/schema";
import { request as httpRequest } from "node:http";
import { readConfig,googleToolAllowed } from "./config";
import { ToolError } from "./errors";
import { CanvasPeer, fetchOpenPeerGrant,fetchRunPeerGrant } from "./peer";
import { ImageResult, TOOL_DESCRIPTIONS, TOOL_HANDLERS, UNTRUSTED_PREFIX, untrusted, type ToolContext, type ToolHandlers } from "./tools";

/** Tools offered in a scope: canvas tools only when the run is scoped to a canvas; pending maker tools never. */
export function toolsForScope(scope: ToolContext["config"]["scope"]): AgentToolName[] {
  if (scope.type === "canvas") return [...AGENT_ACTIVE_TOOL_NAMES];
  return AGENT_ACTIVE_TOOL_NAMES.filter((n) => !CANVAS_WRITE_TOOLS.includes(n) && !CANVAS_READ_TOOLS.includes(n));
}

/**
 * The tools this server registers: the scope's tools, narrowed to the run's own list (STASH_AGENT_TOOLS, which drops
 * view_items for a model without vision). This is the dispatch-side check: a CLI that ignores its permission settings
 * still cannot call a stash tool outside the run's set, because the server never offers it.
 */
export function registeredTools(config: ToolContext["config"]): AgentToolName[] {
  const run = config.tools ?? null;
  return toolsForScope(config.scope).filter(n=>config.mode==="google"?!!run?.has(n)&&googleToolAllowed(n):!run||run.has(n));
}

export function buildServer(ctx: ToolContext, handlers: ToolHandlers = TOOL_HANDLERS): McpServer {
  const server = new McpServer(
    { name: AGENT_MCP_NAME, version: "0.1.0" },
    { instructions: `Work with the Stash House library and canvas. ${UNTRUSTED_PREFIX}` },
  );
  let calls = 0;
  const maxCalls = ctx.config.maxCalls ?? Number.POSITIVE_INFINITY;
  for (const name of registeredTools(ctx.config)) {
    const handler = handlers[name] as (c: ToolContext, i: unknown) => Promise<unknown>;
    server.registerTool(name, { description: TOOL_DESCRIPTIONS[name], inputSchema: AGENT_TOOL_INPUTS[name] }, async (input: unknown) => {
      // Counted at dispatch, before any await: the runner's stream count can lag behind calls already in flight.
      if (++calls > maxCalls) return { isError: true, content: [{ type: "text" as const, text: `this run may make at most ${maxCalls} tool calls` }] };
      try {
        // After a mid-run sync drop, wait for the peer to catch up so no tool reads or writes a stale canvas.
        await ctx.ready?.();
        const out = await handler(ctx, input);
        if (out instanceof ImageResult) {
          return {
            content: [
              { type: "text" as const, text: untrusted(out.meta) },
              ...out.images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
            ],
          };
        }
        return { content: [{ type: "text" as const, text: typeof out === "string" ? out : JSON.stringify(out) }] };
      } catch (err) {
        // Only a ToolError's message is written for the model; anything else may carry paths or raw stderr (Neon WARN 2).
        return { isError: true, content: [{ type: "text" as const, text: err instanceof ToolError ? err.message : "tool failed" }] };
      }
    });
  }
  return server;
}

export async function main(): Promise<void> {
  const config = readConfig();
  // Undici fetch synthesizes Sec-Fetch-Mode. The private lane uses plain node HTTP and never follows redirects.
  const api:ToolContext["api"]=(path,init)=>{
    if(config.mode!=="google")return fetch(`${config.api}${path}`,{...init,redirect:"error",headers:{...(init?.headers as Record<string,string>|undefined),"x-stash-agent-run":config.runId}});
    return new Promise((resolve,reject)=>{
      const headers=new Headers(init?.headers);
      headers.set("x-stash-agent-run",config.runId);headers.set("x-stash-agent-credential",config.credential!);
      const request=httpRequest(config.api+path,{method:init?.method??"GET",headers:Object.fromEntries(headers),signal:init?.signal??undefined},res=>{
        const chunks:Buffer[]=[];
        let size=0;
        res.on("data",(chunk:Buffer)=>{size+=chunk.length;if(size>32*1024*1024){res.destroy();reject(new Error("response too large"));}else chunks.push(chunk);});
        res.on("error",reject);
        res.on("end",()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode??500,headers:Object.fromEntries(Object.entries(res.headers).filter(([,v])=>typeof v==="string") as [string,string][])})));
      });
      request.setTimeout(15000,()=>request.destroy(new Error("private request timed out")));
      request.on("error",reject);
      request.end(typeof init?.body==="string"?init.body:undefined);
    });
  };
  const peer =
    config.scope.type === "canvas"
      ? await CanvasPeer.open({ url: config.sync, canvasId: config.scope.canvasId, ...await (config.mode==="google"?fetchRunPeerGrant(api,config.scope.canvasId):fetchOpenPeerGrant(config.api,config.scope.canvasId)), agentName: config.agentName })
      : null;
  const ctx: ToolContext = {
    config,
    api,
    workspaceId:peer?.workspaceId,
    canvas: peer?.doc ?? null,
    flush: peer ? () => peer.flush() : undefined,
    ready: peer ? () => peer.ready() : undefined,
    budget: { generations: 0, removals: 0, views: 0, maker: {} },
    jobs: new Set(),
  };
  const server = buildServer(ctx);
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await peer?.flush();
    } catch {
      /* best effort */
    }
    peer?.close();
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await server.connect(new StdioServerTransport());
}
