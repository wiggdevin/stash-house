// @vitest-environment node
// Mocked-transport tests for /api/agent/connect/mcp endpoint resolution (N-05).
// Mocking @stash/agent/remote guarantees no real WebSocket or fetch can ever dial live ports 5340/5341.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp } from "../../../src/app/api/agent/connect/mcp/route";
import { resetBrokerForTests } from "../../../src/agent-server/connect/broker";

const remote = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => Response.json({ jsonrpc: "2.0", id: 1, result: { ok: true } })));
vi.mock("@stash/agent/remote", () => ({ remoteMcp: remote }));

const PORT = 5988;
const connectUrl = `http://127.0.0.1:${PORT}/api/agent/connect`;
const mcpUrl = `http://127.0.0.1:${PORT}/api/agent/connect/mcp`;
const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_library", arguments: {} } };

function req(body?: unknown, headers: Record<string, string> = {}, targetUrl = connectUrl) {
  return new Request(targetUrl, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
  });
}

const session = () => GET(req()).headers.get("set-cookie")!.split(";")[0]!;

async function pair(scope: unknown): Promise<string> {
  const res = await POST(req({ action: "create", name: "Endpoint test agent", kind: "mcp", scope }, { cookie: session() }));
  expect(res.status).toBe(200);
  return (await res.json()).token as string;
}

beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1");
  resetBrokerForTests();
  remote.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Connect MCP endpoint resolution (N-05, mocked transport)", () => {
  it("fails clearly when STASH_WEB_PORT is unset instead of deriving from request URL or falling back to 5340", async () => {
    delete process.env.STASH_WEB_PORT;
    vi.stubEnv("STASH_SYNC_PORT", "5989");
    const token = await pair({ type: "canvas", canvasId: "endpoint-canvas" });

    const res = await mcp(req(rpc, { authorization: "Bearer " + token }, mcpUrl));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toMatch(/STASH_WEB_PORT/i);
    expect(remote).not.toHaveBeenCalled();
  });

  it("allows a library pairing when only a remote browser WSS sync URL is set", async () => {
    vi.stubEnv("STASH_WEB_PORT", String(PORT));
    delete process.env.STASH_SYNC_PORT;
    delete process.env.STASH_SYNC_URL;
    vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", "wss://remote-browser.example/sync");

    const token = await pair({ type: "library" });
    const res = await mcp(req(rpc, { authorization: "Bearer " + token }, mcpUrl));
    expect(res.status).toBe(200);
    expect(remote).toHaveBeenCalledTimes(1);
    const cfg = remote.mock.calls[0]![2] as { api: string; sync: string; outsideAgent?: boolean };
    expect(cfg.api).toBe(`http://127.0.0.1:${PORT}/api`);
    expect(cfg.sync).toBe("");
  });

  it("resolves loopback sync for canvas scope and refuses missing or non-loopback sync URLs without falling back to 5341", async () => {
    vi.stubEnv("STASH_WEB_PORT", String(PORT));
    delete process.env.STASH_SYNC_PORT;
    vi.stubEnv("STASH_SYNC_URL", "ws://127.0.0.1:5989");

    const token = await pair({ type: "canvas", canvasId: "endpoint-canvas" });
    const okRes = await mcp(req(rpc, { authorization: "Bearer " + token }, mcpUrl));
    expect(okRes.status).toBe(200);
    expect((remote.mock.calls[0]![2] as { api: string; sync: string })).toMatchObject({
      api: `http://127.0.0.1:${PORT}/api`,
      sync: "ws://127.0.0.1:5989",
    });

    // Missing sync config for canvas scope fails clearly
    remote.mockClear();
    delete process.env.STASH_SYNC_PORT;
    delete process.env.STASH_SYNC_URL;
    delete process.env.NEXT_PUBLIC_STASH_SYNC_URL;
    const missingRes = await mcp(req(rpc, { authorization: "Bearer " + token }, mcpUrl));
    expect(missingRes.status).toBe(500);
    expect(((await missingRes.json()) as { error?: string }).error).toMatch(/sync/i);
    expect(remote).not.toHaveBeenCalled();

    // Non-loopback sync URL for canvas scope is refused
    vi.stubEnv("STASH_SYNC_URL", "wss://remote.example:5989");
    const nonLoopbackRes = await mcp(req(rpc, { authorization: "Bearer " + token }, mcpUrl));
    expect(nonLoopbackRes.status).toBe(500);
    expect(((await nonLoopbackRes.json()) as { error?: string }).error).toMatch(/loopback/i);
    expect(remote).not.toHaveBeenCalled();
  });
});
