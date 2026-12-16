/** Streamable HTTP adapter for authenticated, narrowly scoped Stash House connections. */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { guide, type ConnectionAccess } from "./connect-guide";
import { untrusted } from "./tools";
export type { ConnectionAccess } from "./connect-guide";
import { buildServer, registeredTools, explainErrors } from "./mcp-main";
import { CanvasPeer, fetchOpenPeerGrant } from "./peer";
import type { AgentMcpConfig } from "./config";
import type { ToolContext } from "./tools";
import { registerLiveCanvas, type LiveReader } from "./live-mcp";

export type RemoteBudget = ToolContext["budget"];

/** `live`: the read-only live canvas reader, given only to an enabled canvas MCP pairing. */
export async function remoteMcp(req: Request, body: unknown, config: AgentMcpConfig, budget: RemoteBudget, live?: LiveReader, access?: ConnectionAccess): Promise<Response> {
  const rpc = body as { method?: unknown; params?: { name?: unknown } };
  const peer = config.scope.type === "canvas" && rpc?.method === "tools/call" && rpc.params?.name !== "get_connection" ? await CanvasPeer.open({
    url: config.sync, canvasId: config.scope.canvasId, ...await fetchOpenPeerGrant(config.api,config.scope.canvasId), agentName: config.agentName, timeoutMs: 5000,
  }) : null;
  const server = buildServer({
    config,
    api: access?.api ?? ((path, init) => fetch(config.api + path, { ...init, redirect: "error" })),
    canvas: peer?.doc ?? null,
    ready: peer ? () => peer.ready() : undefined,
    flush: peer ? () => peer.flush() : undefined,
    budget,
  }, undefined, access);
  const names: string[] = registeredTools(config);
  if (access?.describe && config.scope.type === "canvas") {
    names.push("get_connection");
    server.registerTool("get_connection", {
      description: "Read this pairing's canvas, grants, limits and recipes.", inputSchema: z.strictObject({}),
    }, async () => {
      access.authorize();
      const result = { ...access.describe!(), ...guide(names) };
      return { content: [{ type: "text", text: untrusted(result) }] };
    });
  }
  if (live) names.push("get_live_canvas");
  if (live && config.scope.type === "canvas") registerLiveCanvas(server, config.scope.canvasId, live, peer?.doc ?? null, peer ? () => peer.ready() : undefined);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  try {
    explainErrors(transport, names, config.scope.type === "canvas", access);
    await server.connect(transport);
    // JSON (not SSE) response: the tool and its canvas flush have finished before returning.
    return await transport.handleRequest(req, { parsedBody: body });
  } finally {
    peer?.close();
    await server.close().catch(() => {});
  }
}

/** Invitation-only frame review: a separate server with two tools and no canvas peer. */
export { reviewMcp, REVIEW_TOOL_NAMES, type ReviewMcpHandlers, type ReviewSubmission, ReviewToolError } from "./review-mcp";
/** Invitation-only workspace setup: a separate server with one tool and no canvas peer. */
export { setupMcp, SETUP_TOOL_NAME, type SetupMcpHandlers, type SetupToolResult, SetupToolError } from "./setup-mcp";
/** Read-only live canvas selection for enabled canvas MCP pairings. */
export { LIVE_TOOL_NAME, type LiveReader, type LiveTabRecord } from "./live-mcp";
/** Read-only canvas observer: a separate server with get_live_canvas (and view_live_selection with pixels on) and a read-only observe peer. */
export { observerMcp, openObservePeer, FRAME_MOTION_TOOL_NAME, OBSERVER_TOOL_NAMES, PIXEL_OBSERVER_TOOL_NAMES, PIXELS_TOOL_NAME, MOTION_OBSERVER_TOOL_NAMES, MOTION_TOOL_NAME, type MotionViewArgs, type ObserverMcpHandlers, type PixelOutcome, type PixelViewArgs } from "./observer-mcp";
