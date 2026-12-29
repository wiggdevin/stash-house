import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentMcpConfig } from "../src/config";
import { remoteMcp } from "../src/remote";
import { BASE_ENV } from "./helpers";

const ctx: AgentMcpConfig = {
  api: "http://127.0.0.1:5540/api", sync: "ws://127.0.0.1:5541", scope: { type: "library" }, agentName: "byoa.test", runId: "byoa.test",
  context: { surface: "library", selectedNodeIds: [], itemIds: [] }, allowGeneration: false, maxGenerations: 0, maxRemovals: 0,
  tools: new Set(["search_library", "get_canvas", "place_item", "get_item"]), maxCalls: 1,
};
afterEach(() => vi.unstubAllGlobals());
type Result = { result: { serverInfo: { name: string }; tools: { name: string }[]; isError?: boolean; content: { text: string }[] } };
async function rpc(method: string, params: unknown, cfg = ctx, budget: Record<string, unknown> = { generations: 0, removals: 0 }) {
  const body = { jsonrpc: "2.0", id: 1, method, params };
  const res = await remoteMcp(new Request("http://127.0.0.1:5540/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) }), body, cfg, budget as never);
  expect(res.status).toBe(200);
  return res.json() as Promise<Result>;
}

it("speaks streamable HTTP MCP, limits library scope, and keeps Connect suggestions out of stdio errors", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ items: [], pageInfo: { total: 0, nextCursor: null } })));
  expect((await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } })).result.serverInfo.name).toBe("stash");
  expect((await rpc("tools/list", {})).result.tools.map((t) => t.name).sort()).toEqual(["get_item", "search_library"]);
  const search = await rpc("tools/call", { name: "search_library", arguments: { limit: 1 } });
  expect([search.result.isError, search.result.content[0]!.text.includes("untrusted")]).toEqual([undefined, true]);

  const client = new Client({ name: "fixture", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["bin/stash-mcp.mjs"], env: { ...BASE_ENV, STASH_AGENT_SCOPE: JSON.stringify({ type: "library" }), STASH_AGENT_CONTEXT: JSON.stringify({ surface: "library", selectedNodeIds: [], itemIds: [] }) } }));
    const res = await client.callTool({ name: "search_library", arguments: { query: "wrong key" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).not.toContain("Accepted keys");
  } finally { await client.close(); }
}, 20_000);

it("scoped canvas MCP persists an agent-created frame across requests", async () => {
  const { startTestSync, fixtureGrant } = await import("../../../apps/sync/test/fixture");
  const dir = mkdtempSync(join(tmpdir(), "stash-connect-test-"));
  vi.stubEnv("STASH_DB", join(dir, "stash.db")); vi.stubEnv("STASH_CANVAS_DB", join(dir, "canvas.db")); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
  const sync = await startTestSync({ dbPath: join(dir, "canvas.db") }), grant = fixtureGrant("new-design");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ token: grant.token, documentName: grant.name, expiresAt: grant.expiresAt })));
  try {
    const config: AgentMcpConfig = { ...ctx, scope: { type: "canvas", canvasId: "new-design" }, sync: "ws://127.0.0.1:" + sync.port, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] }, tools: new Set(["get_canvas", "create_frame", "add_text"]) };
    const budget = { generations: 0, removals: 0, maker: {} };
    const call = async (name: string, args: unknown) => { const d = await rpc("tools/call", { name, arguments: args }, config, budget); expect(d.result.isError).not.toBe(true); return d.result.content[0]!.text; };
    expect(await call("create_frame", { makeType: "ad", width: 500, height: 500, name: "My new frame" })).toContain("frameId");
    expect(await call("get_canvas", {})).toContain("My new frame");
  } finally { await sync.stop(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
}, 20000);

it("logs a call whose arguments the SDK refused before any handler ran", async () => {
  const seen: unknown[][] = [];
  const res = await rpc("tools/call", { name: "get_item", arguments: { itemId: 5 } }, ctx, { generations: 0, removals: 0, telemetry: { call: (...a: unknown[]) => { seen.push(a); throw new Error("log down"); } } });
  expect(res.result.isError).toBe(true);
  expect(seen).toEqual([["get_item", 0, { message: expect.stringContaining("Input validation error") }]]);
});
