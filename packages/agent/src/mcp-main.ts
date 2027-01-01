import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { frictionInstructions, AGENT_ACTIVE_TOOL_NAMES, AGENT_MCP_NAME, AGENT_TOOL_INPUTS, CANVAS_READ_TOOLS, CANVAS_WRITE_TOOLS, FENCED_RUN_TOOLS, SEAT_RUN_TOOLS, SITE_REVIEW_VIEWS, type AgentToolName } from "@stash/schema";
import { request as httpRequest } from "node:http";
import { googleToolAllowed, readConfig } from "./config";
import { teach, type ConnectionAccess } from "./connect-guide";
import { ToolError, failureOf } from "./errors";
import { markFailure } from "@stash/schema";
import { assertFencedTool, assertSeatTool, withSeatLock } from "./fence";
import { CanvasPeer, fetchOpenPeerGrant, fetchRunPeerGrant, freshGrantToken } from "./peer";
import { CanvasPeerManager } from "./peer-manager";
import { recordImageReceipts } from "./receipts";
import { ImageResult, MAX_VIEW_CALLS, TOOL_HANDLERS, UNTRUSTED_PREFIX, untrusted, type ToolContext, type ToolHandlers } from "./tools";
import { toolDescription } from "./tool-authority";

export const toolsForScope = (scope: ToolContext["config"]["scope"]): AgentToolName[] =>
  scope.type === "canvas" ? [...AGENT_ACTIVE_TOOL_NAMES] : AGENT_ACTIVE_TOOL_NAMES.filter((n) => !CANVAS_WRITE_TOOLS.includes(n) && (!CANVAS_READ_TOOLS.includes(n) || n === "get_canvas"));
export function registeredTools(config: ToolContext["config"]): AgentToolName[] {
  const run = config.tools ?? null;
  return toolsForScope(config.scope).filter((n) =>
    !(config.scope.type === "library" && config.outsideAgent && n === "get_canvas")
    && (!config.fenceFrameId || FENCED_RUN_TOOLS.includes(n))
    && (!config.seat || SEAT_RUN_TOOLS.includes(n))
    && (config.mode === "google" ? !!run?.has(n) && googleToolAllowed(n) : !run || run.has(n)),
  );
}
const RECEIPTS_MAX = MAX_VIEW_CALLS * 6 + SITE_REVIEW_VIEWS * 3;
export function explainErrors(transport: Transport, names: string[], canvas: boolean, access?: ConnectionAccess, unrun?: (name: string, message: string) => void) {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    if ("result" in message && Array.isArray(message.result.content)) {
      const content = message.result.content;
      // arguments the SDK refused never reach a handler, so the door that has no CLI to report them logs them here
      const bad = message.result.isError && typeof content[0]?.text === "string" ? /Input validation error: Invalid arguments for tool (\w{1,64})/.exec(content[0].text) : null;
      if (bad) try { unrun?.(bad[1]!, content[0]!.text as string); } catch { /* telemetry never changes a result */ }
      if (message.result.isError && typeof content[0]?.text === "string") content[0].text = teach(content[0].text, names, canvas, !!access);
      const warnings = access?.warnings();
      if (warnings?.length) content.push({ type: "text", text: warnings.join(". ") });
    }
    return send(message, options);
  };
}
const CALLS_LEFT_WARN = 10;
/**
 * Told with each good result near the end, because the call after the last one ends a chat run, reply and all.
 * No braces: the runner reads a result up to its last one.
 */
const callsSentNote = (sent: number, max: number): string => max - sent > CALLS_LEFT_WARN ? ""
  : `\nTool calls sent in this run: ${sent}, and the limit is ${max}. ${sent < max ? "Finish what matters most, then reply." : "Write your reply now: another call may be refused, or end the run without your reply."}`;
export function buildServer(ctx: ToolContext, handlers: ToolHandlers = TOOL_HANDLERS, access?: ConnectionAccess): McpServer {
  const server = new McpServer(
    { name: AGENT_MCP_NAME, version: "0.1.0" },
    { instructions: access?.describe ? `Start with get_connection for your canvas, tools, limits and recipes. Edit only what this pairing made. Use report_friction for blockers. ${UNTRUSTED_PREFIX}` : `Work with the Stash House library and canvas. ${frictionInstructions} ${UNTRUSTED_PREFIX}` },
  );
  let calls = 0, asked = 0;
  const maxCalls = ctx.config.maxCalls ?? Number.POSITIVE_INFINITY;
  const countLeft = () => { ctx.budget.callsLeft = maxCalls - Math.max(calls, asked); };
  // Every request counts here, on arrival: one whose arguments the SDK refuses never reaches a handler, yet the chat
  // runner counts it. A friction report is free there but not here, so the note gives what was sent, not what is left.
  const connect = server.connect.bind(server);
  server.connect = (transport) => {
    const before = transport.onmessage;
    transport.onmessage = (message, extra) => { if ("method" in message && message.method === "tools/call") { asked++; countLeft(); } before?.(message, extra); };
    return connect(transport);
  };
  // a pairing has limits of its own and no run to end
  const callsNote = () => {
    const text = access ? "" : callsSentNote(asked, maxCalls);
    return text ? [{ type: "text" as const, text }] : [];
  };
  for (const name of registeredTools(ctx.config)) {
    const handler = handlers[name] as (c: ToolContext, i: unknown) => Promise<unknown>;
    const description = access && name === "view_frame"
      ? "Pass frameIds for up to 3 frames on this canvas. For a site pass its owner frame alone to see the first screen of the revision this pairing wrote. For one motion frame pass timesMs. Skipped frames were not seen."
      : access && name === "get_selection" ? "Connect has no chat selection. Use get_live_canvas if available for read-only live selection." : toolDescription(ctx, name);
    server.registerTool(name, { description, inputSchema: AGENT_TOOL_INPUTS[name] }, async (input: unknown, extra: { signal: AbortSignal }) => {
      calls++; countLeft();
      if (calls > maxCalls) return { isError: true, content: [{ type: "text" as const, text: `this run may make at most ${maxCalls} tool calls` }] };
      let entered = false;
      try {
        access?.authorize();
        const refusal = access?.limitError(name);
        if (refusal) throw new ToolError(refusal);
        await ctx.ready?.();
        assertFencedTool(ctx, name); assertSeatTool(ctx, name);
        const out = await withSeatLock(ctx, name, () => { entered = true; return handler(name === "view_items" ? { ...ctx, viewSignal: extra.signal } : ctx, input); });
        if (access && name === "search_library" && typeof out === "string") {
          const hint = ctx.config.tools?.has("view_items") ? access.limitError("view_items") ?? "For previews call view_items with items: [{itemId}] using each result's id." : "The owner can turn on images when creating a new canvas MCP pairing.";
          return { content: [{ type: "text" as const, text: out }, { type: "text" as const, text: hint }] };
        }
        if (out instanceof ImageResult) {
          if (name === "view_items" || name === "view_frame") recordImageReceipts(out.images, RECEIPTS_MAX);
          return { content: [{ type: "text" as const, text: untrusted(out.meta) }, ...out.images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })), ...callsNote()] };
        }
        return { content: [{ type: "text" as const, text: typeof out === "string" ? out : JSON.stringify(out) }, ...callsNote()] };
      } catch (err) {
        // the chat run log sees only this text (through the CLI), so the code and status travel in it
        const why = err instanceof ToolError ? err.message : "tool failed";
        // the handler logs its own failures; a refusal before it (pairing, limit, readiness, fence) is logged here
        if (!entered) try { ctx.budget.telemetry?.call(name, 0, failureOf(err)); } catch { /* telemetry never interrupts a tool */ }
        return { isError: true, content: [{ type: "text" as const, text: access ? why : markFailure(why, failureOf(err)) }] };
      }
    });
  }
  return server;
}
export async function main(): Promise<void> {
  const config = readConfig();
  const api: ToolContext["api"] = (path, init) => {
    if (config.mode !== "google") return fetch(`${config.api}${path}`, { ...init, redirect: "error", headers: { ...(init?.headers as Record<string, string> | undefined), "x-stash-agent-run": config.runId } });
    return new Promise((resolve, reject) => {
      const headers = new Headers(init?.headers);
      headers.set("x-stash-agent-run", config.runId); headers.set("x-stash-agent-credential", config.credential!);
      const req = httpRequest(config.api + path, { method: init?.method ?? "GET", headers: Object.fromEntries(headers), signal: init?.signal ?? undefined }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 32 * 1024 * 1024) { res.destroy(); reject(new Error("response too large")); } else chunks.push(chunk); });
        res.on("error", reject);
        res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500, headers: Object.fromEntries(Object.entries(res.headers).filter(([, v]) => typeof v === "string") as [string, string][]) })));
      });
      req.setTimeout(path === "/agent/view" ? 50_000 : 15_000, () => req.destroy(new Error("private request timed out")));
      req.on("error", reject); req.end(typeof init?.body === "string" ? init.body : undefined);
    });
  };
  const canvasId = config.scope.type === "canvas" ? config.scope.canvasId : null;
  const fetchGrant = () => (config.mode === "google" ? fetchRunPeerGrant(api, canvasId!) : fetchOpenPeerGrant(config.api, canvasId!));
  const first = canvasId ? await fetchGrant() : null;
  const peer = canvasId && first ? await CanvasPeer.open({ url: config.sync, canvasId, documentName: first.documentName, token: freshGrantToken(first, fetchGrant), agentName: config.agentName }) : null;
  const peerManager = new CanvasPeerManager({ config, api, initialPeer: peer });
  // canvas is read through the peer at each call: a write the sync server refuses makes the peer reload its copy
  const server = buildServer({
    config, api, workspaceId: peer?.workspaceId, get canvas() { return peer?.doc ?? null; }, peerManager,
    flush: peer ? (written) => peer.flush(written) : undefined, ready: peer ? () => peer.ready() : undefined, latest: peer ? async () => { await peer.latest(); } : undefined,
    applyExact: peer ? (doc, update, origin) => peer.applyExact(doc, update, origin) : undefined,
    budget: { generations: 0, removals: 0, views: 0, maker: {} }, jobs: new Set(),
  });
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await peerManager.closeAll(); await server.close().catch(() => {}); process.exit(0);
  };
  process.stdin.on("end", shutdown); process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
  await server.connect(new StdioServerTransport());
}
