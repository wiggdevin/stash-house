/**
 * stash MCP stdio server (owner: Agent-A). `claude -p --strict-mcp-config` starts it through bin/stash-mcp.mjs.
 * Registers AGENT_ACTIVE_TOOL_NAMES (AGENT_TOOL_NAMES minus AGENT_TOOLS_PENDING) under server name AGENT_MCP_NAME (canvas tools only in canvas scope).
 * Port of morphic-studio-clone agent/src/mcp.ts.
 * In canvas scope it joins the canvas as a Hocuspocus peer (peer.ts) before serving, so canvas tools read a synced
 * doc and every write is flushed to the sync server before the tool answers.
 */
import { teach, type ConnectionAccess } from "./connect-guide";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { frictionInstructions, AGENT_ACTIVE_TOOL_NAMES, AGENT_MCP_NAME, AGENT_TOOL_INPUTS, CANVAS_READ_TOOLS, CANVAS_WRITE_TOOLS, FENCED_RUN_TOOLS, SEAT_RUN_TOOLS, SITE_REVIEW_VIEWS, type AgentToolName } from "@stash/schema";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, writeSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { readConfig,googleToolAllowed } from "./config";
import { ToolError } from "./errors";
import { assertFencedTool, assertSeatTool, withSeatLock } from "./fence";
import { CanvasPeer, fetchOpenPeerGrant,fetchRunPeerGrant,freshGrantToken } from "./peer";
import { ImageResult, MAX_VIEW_CALLS, TOOL_DESCRIPTIONS, TOOL_HANDLERS, UNTRUSTED_PREFIX, untrusted, type ToolContext, type ToolHandlers } from "./tools";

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
  return toolsForScope(config.scope).filter(n=>(!config.fenceFrameId||FENCED_RUN_TOOLS.includes(n))&&(!config.seat||SEAT_RUN_TOOLS.includes(n))&&(config.mode==="google"?!!run?.has(n)&&googleToolAllowed(n):!run||run.has(n)));
}

/**
 * Image receipts one run can need: 6 images per view call over the shared view calls, plus the one image of each site
 * review view (audit 2026-12-15). The agy hook's own read cap (AGY_MAX_IMAGE_READS, 60) stays above this.
 */
const RECEIPTS_MAX = MAX_VIEW_CALLS * 6 + SITE_REVIEW_VIEWS;

// The agy driver alone supplies this private, pre-created file. Never accept a path from tool input.
function recordImageReceipts(images: ImageResult["images"]): void {
  const path = process.env.STASH_AGY_VIEWS;
  if (!path || !images.length) return;
  if (!/\/\.gemini\/config\/views-[\da-f-]{36}\.sha256$/.test(path)) throw new Error("invalid image receipt path");
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) || st.size + images.length * 65 > RECEIPTS_MAX * 65)
      throw new Error("invalid image receipt file");
    writeSync(fd, images.map((i) => createHash("sha256").update(i.data, "base64").digest("hex") + "\n").join(""));
  } finally {
    closeSync(fd);
  }
}

export function explainErrors(transport: Transport, names: string[], canvas: boolean, access?: ConnectionAccess) {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    if ("result" in message && Array.isArray(message.result.content)) {
      const content = message.result.content;
      if (message.result.isError && typeof content[0]?.text === "string")
        content[0].text = teach(content[0].text, names, canvas, !!access);
      const warnings = access?.warnings();
      if (warnings?.length) content.push({ type: "text", text: warnings.join(". ") });
    }
    return send(message, options);
  };
}

export function buildServer(ctx: ToolContext, handlers: ToolHandlers = TOOL_HANDLERS, access?: ConnectionAccess): McpServer {
  const server = new McpServer(
    { name: AGENT_MCP_NAME, version: "0.1.0" },
    { instructions: access?.describe ? `Start with get_connection for your canvas, tools, limits and recipes. Edit only what this pairing made. Use report_friction for blockers. ${UNTRUSTED_PREFIX}` : `Work with the Stash House library and canvas. ${frictionInstructions} ${UNTRUSTED_PREFIX}` },
  );
  let calls = 0;
  const maxCalls = ctx.config.maxCalls ?? Number.POSITIVE_INFINITY;
  for (const name of registeredTools(ctx.config)) {
    const handler = handlers[name] as (c: ToolContext, i: unknown) => Promise<unknown>;
    const description = access && name === "view_frame"
      ? "Pass frameIds for up to 3 frames on this canvas. For a site pass its owner frame alone to see the first screen of the revision this pairing wrote. For one motion frame pass timesMs. Skipped frames were not seen."
      : access && name === "get_selection"
        ? "Connect has no chat selection. Use get_live_canvas if available for read-only live selection."
        : TOOL_DESCRIPTIONS[name];
    server.registerTool(name, { description, inputSchema: AGENT_TOOL_INPUTS[name] }, async (input: unknown, extra: { signal: AbortSignal }) => {
      // Counted at dispatch, before any await: the runner's stream count can lag behind calls already in flight.
      if (++calls > maxCalls) return { isError: true, content: [{ type: "text" as const, text: `this run may make at most ${maxCalls} tool calls` }] };
      try {
        // After a mid-run sync drop, wait for the peer to catch up so no tool reads or writes a stale canvas.
        access?.authorize();
        const refusal = access?.limitError(name);
        if (refusal) throw new ToolError(refusal);
        await ctx.ready?.();
        assertFencedTool(ctx, name);
        assertSeatTool(ctx, name);
        const request = name === "view_items" ? { ...ctx, viewSignal: extra.signal } : ctx;
        const out = await withSeatLock(ctx, name, () => handler(request, input));
        if (access && name === "search_library" && typeof out === "string") {
          const hint = ctx.config.tools?.has("view_items")
            ? "For previews call view_items with items: [{itemId}] using each result's id."
            : "The owner can turn on images when creating a new canvas MCP pairing.";
          return { content: [{ type: "text" as const, text: out }, { type: "text" as const, text: hint }] };
        }
        if (out instanceof ImageResult) {
          if (name === "view_items" || name === "view_frame") recordImageReceipts(out.images);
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
      // A view has its own 40-second server deadline across all items, including motion decodes.
      request.setTimeout(path === "/agent/view" ? 50_000 : 15_000,()=>request.destroy(new Error("private request timed out")));
      request.on("error",reject);
      request.end(typeof init?.body==="string"?init.body:undefined);
    });
  };
  const canvasId = config.scope.type === "canvas" ? config.scope.canvasId : null;
  // One grant names the document; every reconnect fetches a fresh one, so a run longer than a grant can rejoin.
  const fetchGrant = () => (config.mode === "google" ? fetchRunPeerGrant(api, canvasId!) : fetchOpenPeerGrant(config.api, canvasId!));
  const first = canvasId ? await fetchGrant() : null;
  const peer =
    canvasId && first
      ? await CanvasPeer.open({ url: config.sync, canvasId, documentName: first.documentName, token: freshGrantToken(first, fetchGrant), agentName: config.agentName })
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
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
