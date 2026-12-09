/** Streamable HTTP adapter for authenticated, narrowly scoped Stash House connections. */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { buildServer } from "./mcp-main";
import { CanvasPeer, fetchOpenPeerGrant } from "./peer";
import type { AgentMcpConfig } from "./config";
import type { ToolContext } from "./tools";

export type RemoteBudget = ToolContext["budget"];

export async function remoteMcp(req: Request, body: unknown, config: AgentMcpConfig, budget: RemoteBudget): Promise<Response> {
  const peer = config.scope.type === "canvas" && (body as {method?:unknown})?.method === "tools/call" ? await CanvasPeer.open({
    url: config.sync, canvasId: config.scope.canvasId, ...await fetchOpenPeerGrant(config.api,config.scope.canvasId), agentName: config.agentName, timeoutMs: 5000,
  }) : null;
  const server = buildServer({
    config,
    api: (path, init) => fetch(config.api + path, { ...init, redirect: "error" }),
    canvas: peer?.doc ?? null,
    ready: peer ? () => peer.ready() : undefined,
    flush: peer ? () => peer.flush() : undefined,
    budget,
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  try {
    await server.connect(transport);
    // JSON (not SSE) response: the tool and its canvas flush have finished before returning.
    return await transport.handleRequest(req, { parsedBody: body });
  } finally {
    peer?.close();
    await server.close().catch(() => {});
  }
}
