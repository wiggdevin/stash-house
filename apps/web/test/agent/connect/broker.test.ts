// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as worker } from "../../../src/app/api/agent/connect/companion/route";
import { POST as mcp } from "../../../src/app/api/agent/connect/mcp/route";
import { resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { makeConnectApi } from "./_harness";

const remote = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => Response.json({ jsonrpc: "2.0", id: 1, result: { ok: true } })));
vi.mock("@stash/agent/remote", () => ({ remoteMcp: remote }));

const PORT = 5988;
const api = makeConnectApi({ GET, POST, mcp, origin: `http://127.0.0.1:${PORT}` });
const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
const callRpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_library", arguments: {} } };
const auth = (token: string) => ({ authorization: "Bearer " + token });
async function creation(cookie: string, kind: "mcp" | "companion" = "mcp", scope: unknown = { type: "library" }) {
  const res = await api.owner(cookie, { action: "create", name: "My agent", kind, scope });
  expect(res.status).toBe(200);
  return res.json();
}

beforeEach(() => { vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_WEB_PORT", String(PORT)); resetBrokerForTests(); remote.mockClear(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("bring your own agent broker", () => {
  it("creates private browser-owned pairings, returns token once, revokes, serializes calls and enforces caps", async () => {
    const cookie = api.session(), other = api.session(), c = await creation(cookie);
    const ownerList = await GET(api.req(undefined, { cookie })).json();
    expect(ownerList.connections).toHaveLength(1);
    expect(JSON.stringify(ownerList)).not.toContain(c.token);
    expect((await GET(api.req(undefined, { cookie: other })).json()).connections).toEqual([]);
    expect((await api.owner(other, { action: "revoke", id: c.connection.id })).status).toBe(404);
    expect((await mcp(api.req(rpc, auth(c.token), api.mcpUrl))).status).toBe(200);
    const cfg = remote.mock.calls[0]![2] as { scope: unknown; allowGeneration: boolean; tools: Set<string> };
    expect(cfg.scope).toEqual({ type: "library" }); expect(cfg.allowGeneration).toBe(false);
    expect(cfg.tools.has("remove_nodes") || cfg.tools.has("generate_image")).toBe(false);

    // Serializes parallel calls and rechecks revoked queued connection.
    remote.mockClear();
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    remote.mockImplementationOnce(async () => { await gate; return Response.json({ ok: true }); });
    const first = mcp(api.req(rpc, auth(c.token), api.mcpUrl));
    await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(1));
    const second = mcp(api.req(rpc, auth(c.token), api.mcpUrl));
    await api.revoke(cookie, c.connection.id); release();
    expect((await first).status).toBe(200); expect((await second).status).toBe(401); expect(remote).toHaveBeenCalledTimes(1);

    // Blocks foreign requests and enforces 8/browser cap + disabled flag.
    expect((await POST(api.req({ action: "create", name: "New", kind: "mcp", scope: { type: "library" } }, { cookie, origin: "https://example.com" }))).status).toBe(403);
    for (let i = 0; i < 8; i++) await creation(cookie);
    expect((await api.owner(cookie, { action: "create", name: "New", kind: "mcp", scope: { type: "library" } })).status).toBe(429);
    vi.stubEnv("STASH_ENABLE_BYOA", "0");
    expect(GET(api.req()).status).toBe(404); expect((await mcp(api.req(rpc, {}, api.mcpUrl))).status).toBe(404);
  });

  it("pairs a companion worker, runs single-use job tokens, handles cancel/expiry, and counts 120 card calls", async () => {
    const cookie = api.session(), c = await creation(cookie, "companion", { type: "canvas", canvasId: "main" });
    const w = (body: unknown) => worker(api.req(body, auth(c.token), api.url + "/companion"));
    expect((await mcp(api.req(rpc, auth(c.token), api.mcpUrl))).status).toBe(401);
    expect((await api.owner(cookie, { action: "send", id: c.connection.id, message: "Create poster" })).status).toBe(200);
    const { job } = await (await w({ action: "poll" })).json();
    expect(job).toMatchObject({ message: "Create poster", scope: { type: "canvas", canvasId: "main" } }); expect(job.token).toBeUndefined();
    expect((await (await w({ action: "poll" })).json()).job).toBeNull();
    const { token: runToken } = await (await w({ action: "approve", jobId: job.id })).json();
    expect((await (await w({ action: "status", jobId: job.id })).json()).active).toBe(true);
    expect((await mcp(api.req(rpc, auth(runToken), api.mcpUrl))).status).toBe(200);
    expect((await w({ action: "finish", jobId: job.id, ok: true, text: "Frame created" })).status).toBe(200);
    expect((await mcp(api.req(rpc, auth(runToken), api.mcpUrl))).status).toBe(401);
    const listed = await GET(api.req(undefined, { cookie })).json();
    expect(listed.connections[0].job).toMatchObject({ status: "done", text: "Frame created" });
    expect(JSON.stringify(listed)).not.toContain(runToken);

    // Cancel before approve and cancel while running + expiry.
    await api.owner(cookie, { action: "send", id: c.connection.id, message: "Second" });
    const j2 = (await (await w({ action: "poll" })).json()).job;
    await api.owner(cookie, { action: "cancel", id: c.connection.id });
    expect((await w({ action: "approve", jobId: j2.id })).status).toBe(409);
    expect((await w({ action: "finish", jobId: j2.id, ok: true, text: "late" })).status).toBe(409);
    await api.owner(cookie, { action: "send", id: c.connection.id, message: "Third" });
    const j3 = (await (await w({ action: "poll" })).json()).job;
    const { token: rt3 } = await (await w({ action: "approve", jobId: j3.id })).json();
    await api.owner(cookie, { action: "cancel", id: c.connection.id });
    expect((await (await w({ action: "status", jobId: j3.id })).json()).active).toBe(false);
    expect((await mcp(api.req(rpc, auth(rt3), api.mcpUrl))).status).toBe(401);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 3600_000);
    expect((await w({ action: "poll" })).status).toBe(401);
    vi.restoreAllMocks();

    // 120 card tool call budget.
    remote.mockClear();
    const mc = await creation(api.session(), "mcp", { type: "canvas", canvasId: "main" });
    const names = ["add_card", "update_card", "add_card_row", "set_card_row"];
    for (let i = 0; i < 120; i++) expect((await api.callTool(mc.token, names[i % 4]!, {})).status).toBe(200);
    expect((await api.callTool(mc.token, "add_card", {})).status).toBe(429);
    expect(remote).toHaveBeenCalledTimes(120);
    const cfg = remote.mock.calls[0]![2] as { tools: Set<string>; maxRemovals: number; maxGenerations: number; allowGeneration: boolean };
    for (const n of names) expect(cfg.tools.has(n)).toBe(true);
    expect(cfg).toMatchObject({ allowGeneration: false, maxGenerations: 0, maxRemovals: 0 });
  });

  it("resolves MCP endpoints strictly (requires STASH_WEB_PORT and loopback sync for canvas; library allows remote WSS)", async () => {
    delete process.env.STASH_WEB_PORT; vi.stubEnv("STASH_SYNC_PORT", "5989");
    const cTok = (await creation(api.session(), "mcp", { type: "canvas", canvasId: "endpoint-canvas" })).token as string;
    const noPort = await mcp(api.req(callRpc, auth(cTok), api.mcpUrl));
    expect(noPort.status).toBe(500); expect((await noPort.json()).error).toMatch(/STASH_WEB_PORT/i); expect(remote).not.toHaveBeenCalled();

    vi.stubEnv("STASH_WEB_PORT", String(PORT)); delete process.env.STASH_SYNC_PORT; delete process.env.STASH_SYNC_URL;
    vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", "wss://remote-browser.example/sync");
    const lTok = (await creation(api.session(), "mcp", { type: "library" })).token as string;
    expect((await mcp(api.req(callRpc, auth(lTok), api.mcpUrl))).status).toBe(200);
    expect(remote.mock.calls[0]![2]).toMatchObject({ api: `http://127.0.0.1:${PORT}/api`, sync: "" });

    remote.mockClear(); vi.stubEnv("STASH_SYNC_URL", "ws://127.0.0.1:5989");
    expect((await mcp(api.req(callRpc, auth(cTok), api.mcpUrl))).status).toBe(200);
    expect(remote.mock.calls[0]![2]).toMatchObject({ api: `http://127.0.0.1:${PORT}/api`, sync: "ws://127.0.0.1:5989" });

    remote.mockClear(); delete process.env.STASH_SYNC_URL; delete process.env.NEXT_PUBLIC_STASH_SYNC_URL;
    const missing = await mcp(api.req(callRpc, auth(cTok), api.mcpUrl));
    expect(missing.status).toBe(500); expect((await missing.json()).error).toMatch(/sync/i); expect(remote).not.toHaveBeenCalled();

    vi.stubEnv("STASH_SYNC_URL", "wss://remote.example:5989");
    const nonLoop = await mcp(api.req(callRpc, auth(cTok), api.mcpUrl));
    expect(nonLoop.status).toBe(500); expect((await nonLoop.json()).error).toMatch(/loopback/i); expect(remote).not.toHaveBeenCalled();
  });
});
