import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { AgentToolName } from "@stash/schema";
import type { AgentMcpConfig } from "./config";
import { guide, type ConnectionAccess } from "./connect-guide";
import { registerLiveCanvas, type LiveReader } from "./live-mcp";
import { buildServer, explainErrors, registeredTools } from "./mcp-main";
import { CanvasPeer, fetchOpenPeerGrant } from "./peer";
import type { ToolContext } from "./tools";
import { untrusted } from "./untrusted";

export type { ConnectionAccess } from "./connect-guide";
export type RemoteBudget = ToolContext["budget"];

/** The peer's copy once it holds what the sync server holds; a peer-like object without latest() (a test double) is made ready, as peer-manager.ts does. */
const freshen = (p: { latest?: () => Promise<unknown>; ready: () => Promise<void> }): Promise<unknown> => (p.latest ? p.latest() : p.ready());

export async function remoteMcp(req: Request, body: unknown, config: AgentMcpConfig, budget: RemoteBudget, live?: LiveReader, access?: ConnectionAccess): Promise<Response> {
  const rpc = body as { method?: unknown; params?: { name?: unknown } };
  const peer = config.scope.type === "canvas" && rpc?.method === "tools/call" && rpc.params?.name !== "get_connection"
    ? await CanvasPeer.open({ url: config.sync, canvasId: config.scope.canvasId, ...await fetchOpenPeerGrant(config.api, config.scope.canvasId), agentName: config.agentName, timeoutMs: 5000 })
    : null;
  const effectiveConfig: AgentMcpConfig = config.scope.type === "library" ? { ...config, outsideAgent: true } : config;
  const server = buildServer({
    config: effectiveConfig, api: access?.api ?? ((path, init) => fetch(config.api + path, { ...init, redirect: "error" })),
    get canvas() { return peer?.doc ?? null; }, ready: peer ? () => peer.ready() : undefined, latest: peer ? async () => { await freshen(peer); } : undefined, flush: peer ? (written) => peer.flush(written) : undefined,
    applyExact: peer ? (doc, update, origin) => peer.applyExact(doc, update, origin) : undefined, budget,
  }, undefined, access);
  const names: string[] = registeredTools(effectiveConfig);
  if (access?.describe && config.scope.type === "canvas") {
    names.push("get_connection");
    server.registerTool("get_connection", { description: "Read this pairing's canvas, grants, limits and recipes.", inputSchema: z.strictObject({}) }, async () => {
      access.authorize();
      return { content: [{ type: "text", text: untrusted({ ...access.describe!(), ...guide(names) }) }] };
    });
  }
  if (live) names.push("get_live_canvas");
  if (live && config.scope.type === "canvas") registerLiveCanvas(server, config.scope.canvasId, live, peer?.doc ?? null, peer ? () => peer.ready() : undefined);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  try {
    explainErrors(transport, names, config.scope.type === "canvas", access, (name, message) => { if (names.includes(name)) budget.telemetry?.call(name as AgentToolName, 0, { message }); });
    await server.connect(transport);
    return await transport.handleRequest(req, { parsedBody: body });
  } finally { peer?.close(); await server.close().catch(() => {}); }
}

export { reviewMcp, REVIEW_TOOL_NAMES, type ReviewMcpHandlers, type ReviewSubmission, ReviewToolError } from "./review-mcp";
export { setupMcp, SETUP_TOOL_NAME, type SetupMcpHandlers, type SetupToolResult, SetupToolError } from "./setup-mcp";
export { LIVE_TOOL_NAME, type LiveReader, type LiveTabRecord } from "./live-mcp";
export { observerMcp, openObservePeer, FRAME_MOTION_TOOL_NAME, OBSERVER_TOOL_NAMES, PIXEL_OBSERVER_TOOL_NAMES, PIXELS_TOOL_NAME, MOTION_OBSERVER_TOOL_NAMES, MOTION_TOOL_NAME, type MotionViewArgs, type ObserverMcpHandlers, type PixelOutcome, type PixelViewArgs } from "./observer-mcp";
