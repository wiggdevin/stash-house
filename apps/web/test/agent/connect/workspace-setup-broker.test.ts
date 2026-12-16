// @vitest-environment node
// #14 workspace setup broker and its single-purpose MCP client. Synthetic data only: a temp library with no items,
// user items in the per-file temp store, and the data commit seam (`commitWorkspaceSetup`) replaced by a
// contract-shaped fake that writes through the real Store in one transaction. Clients speak the real MCP SDK protocol
// (SDK Client + Streamable HTTP transport) to the real route. The existing remote adapter is a spy that must stay unused.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildUserItem, getStore, type Store } from "@stash/data";
import { CreateItemInputSchema, type StashItem } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp, GET as mcpGet, DELETE as mcpDelete } from "../../../src/app/api/agent/connect/mcp/route";
import { POST as worker } from "../../../src/app/api/agent/connect/companion/route";
import { CONNECT_TOOLS, resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { simulateRestartForTests as restartReviews } from "../../../src/agent-server/connect/review-grants";
import { setupStatsForTests, simulateSetupRestartForTests } from "../../../src/agent-server/connect/setup-grants";
import { SETUP_GRANT_MS, SETUP_PREVIEW_MS, type SetupPlan, type SetupResult } from "../../../src/contracts/workspace-setup";
import { fixtureScope } from "../../fixture-store";

// The real library is never read: an empty synthetic one, before anything calls getLibrary().
const library = join(mkdtempSync(join(dirname(process.env.STASH_DB!), "setup-library-")), "library");
mkdirSync(library);
writeFileSync(join(library, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-12", boards: [], items: [] }));
process.env.STASH_DATA_HOME = library;

// ---- The data seam: same signature and phases as the @stash/data contract ---------------------------------------
type Pick = { itemId: string; part: string | null; sourceSaveId?: string };
type CommitInput = { requestId: string; approvalDigest: string; expires: number; boardTitle: string; canvasTitle: string; picks: readonly Pick[] };
type Receipt = { requestId: string; boardId: string; canvasId: string; added: number; existing: number };
const seam = vi.hoisted(() => ({
  receipts: new Map<string, { digest: string; result: unknown }>(),
  writes: 0,
  inputs: [] as unknown[],
  phases: [] as string[][],
  fail: null as null | (() => void),
}));
vi.mock("@stash/data", async (importOriginal) => {
  const real = await importOriginal<typeof import("@stash/data")>();
  class WorkspaceSetupError extends Error {
    constructor(readonly status: 400 | 403 | 409 | 410, message: string) { super(message); }
  }
  function commitWorkspaceSetup(store: Store, input: CommitInput, guard: (phase: "access" | "picks") => void): Receipt {
    const phases: string[] = [];
    seam.phases.push(phases);
    seam.inputs.push(structuredClone(input));
    const check = (phase: "access" | "picks") => { phases.push(phase); guard(phase); };
    return store.transaction(() => {
      store.assertOwner();
      if (input.expires <= Date.now()) throw new WorkspaceSetupError(410, "This setup permission has expired.");
      check("access");
      const prior = seam.receipts.get(input.requestId);
      if (prior) {
        if (prior.digest !== input.approvalDigest) throw new WorkspaceSetupError(409, "The request changed.");
        return prior.result as Receipt;
      }
      check("picks");
      const board = store.createBoard({ title: input.boardTitle });
      let added = 0;
      for (const p of input.picks) added += store.addSaves(board.id, [p.itemId], p.part).length;
      seam.fail?.();
      const canvasId = "cv-" + randomBytes(8).toString("hex");
      store.registerCanvas(canvasId, input.canvasTitle);
      const result = { requestId: input.requestId, boardId: board.id, canvasId, added, existing: 0 };
      seam.receipts.set(input.requestId, { digest: input.approvalDigest, result });
      seam.writes++;
      return result;
    });
  }
  return { ...real, WorkspaceSetupError, commitWorkspaceSetup };
});

const remote = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => Response.json({ jsonrpc: "2.0", id: 1, result: {} })));
// `hold` parks the next setup request inside its invitation queue, after the grant check, so a cancel can land.
const gate = vi.hoisted(() => ({ hold: null as Promise<void> | null, entered: null as (() => void) | null }));
vi.mock("@stash/agent/remote", async (importOriginal) => {
  const real = await importOriginal<typeof import("@stash/agent/remote")>();
  return {
    ...real,
    remoteMcp: remote,
    setupMcp: async (...args: Parameters<typeof real.setupMcp>) => {
      const hold = gate.hold;
      if (hold) { gate.hold = null; gate.entered?.(); await hold; }
      return real.setupMcp(...args);
    },
  };
});

const sdk = createRequire(fileURLToPath(new URL("../../../../../packages/agent/package.json", import.meta.url)));
type SdkClient = {
  connect(t: unknown): Promise<void>; close(): Promise<void>;
  listTools(): Promise<{ tools: { name: string; inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown } }[] }>;
  callTool(p: { name: string; arguments: Record<string, unknown> }): Promise<{ isError?: boolean; content: { type: string; text?: string }[] }>;
};
const { Client } = await import(sdk.resolve("@modelcontextprotocol/sdk/client/index.js")) as { Client: new (i: { name: string; version: string }) => SdkClient };
const { StreamableHTTPClientTransport } = await import(sdk.resolve("@modelcontextprotocol/sdk/client/streamableHttp.js")) as {
  StreamableHTTPClientTransport: new (u: URL, o: { requestInit: RequestInit; fetch: (u: string | URL, i?: RequestInit) => Promise<Response> }) => unknown;
};

const base = "http://127.0.0.1:6093/api/agent/connect";
const mcpUrl = base + "/mcp";
const hex = (n: number) => n.toString(16).padStart(32, "0");

function req(body?: unknown, headers: Record<string, string> = {}, url = base, signal?: AbortSignal) {
  return new Request(url, {
    ...(body === undefined ? {} : { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, signal,
  });
}
const session = () => GET(req()).headers.get("set-cookie")!.split(";")[0]!;
const owner = (cookie: string, body: unknown, signal?: AbortSignal) => POST(req(body, { cookie }, base, signal));
const rpc = (token: string, method: string, params: unknown = {}) =>
  mcp(req({ jsonrpc: "2.0", id: 1, method, params }, { authorization: "Bearer " + token }, mcpUrl));
const deferred = <T = void>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

async function client(token: string): Promise<SdkClient> {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { authorization: "Bearer " + token } },
    fetch: async (url, init) => {
      const r = new Request(url, init);
      return r.method === "POST" ? mcp(r) : r.method === "DELETE" ? mcpDelete(r) : mcpGet(r);
    },
  });
  const c = new Client({ name: "synthetic-setup-client", version: "0.0.0" });
  await c.connect(transport);
  return c;
}

type Fixture = { store: Store; link: StashItem; prompt: StashItem; palette: StashItem; note: StashItem; sourceBoard: string; savedPart: string; plan: SetupPlan };
function fixture(): Fixture {
  const store = getStore(fixtureScope());
  const make = (kind: keyof typeof CREATE_INPUTS, title?: string) =>
    store.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS[kind], ...(title ? { title } : {}) })));
  const link = make("link"), prompt = make("prompt"), palette = make("palette"), note = make("link", "Second link");
  const sourceBoard = store.createBoard({ title: "Spring sources" }).id;
  const savedPart = store.addSaves(sourceBoard, [palette.id], "swatches")[0]!.id;
  const plan: SetupPlan = {
    agentName: "Layout helper", client: "claude-code", boardTitle: "Spring references", canvasTitle: "Spring layout",
    picks: [
      { itemId: link.id, part: null },
      { itemId: prompt.id, part: null },
      { itemId: prompt.id, part: "text" },
      { itemId: palette.id, part: null },
      { itemId: palette.id, part: "swatches", sourceSaveId: savedPart },
      { itemId: note.id, part: null },
    ],
  };
  return { store, link, prompt, palette, note, sourceBoard, savedPart, plan };
}

async function preview(cookie: string, plan: SetupPlan) {
  const res = await owner(cookie, { action: "setupPreview", plan });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return (await res.json()).preview as { requestId: string; plan: SetupPlan; titles: string[]; destination: string; expires: number };
}
async function approve(cookie: string, requestId: string) {
  const res = await owner(cookie, { action: "setupApprove", requestId });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return { res, body: await res.json() as { setup: { requestId: string; status: string }; token: string } };
}
const list = async (cookie: string) => (await (await owner(cookie, { action: "setupList" })).json()).setups as {
  requestId: string; status: string; count: number; result: SetupResult | null; agentName: string; client: string; boardTitle: string; canvasTitle: string; expires: number;
}[];
const parse = (r: { content: { text?: string }[] }) => JSON.parse(r.content[0]!.text!) as SetupResult;
const boardCount = (store: Store) => store.listBoards().length;
const canvasCount = (store: Store) => store.listCanvases().length;

beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1");
  vi.stubEnv("STASH_AUTH_MODE", "open");
  delete process.env.STASH_WEB_PORT; // the setup path needs neither the loopback API nor sync
  resetBrokerForTests(); restartReviews(); simulateSetupRestartForTests();
  remote.mockClear(); gate.hold = null; gate.entered = null;
  seam.receipts.clear(); seam.writes = 0; seam.inputs = []; seam.phases = []; seam.fail = null;
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in setup tests"); }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); simulateSetupRestartForTests(); });

describe("workspace setup: approve once, run once, replay", () => {
  it("previews exact picks, runs one approved setup and replays the same links and counts after a lost response", async () => {
    const f = fixture();
    const cookie = session();
    const boardsBefore = boardCount(f.store), canvasesBefore = canvasCount(f.store);
    const p = await preview(cookie, f.plan);
    expect(p.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(p.plan).toEqual(f.plan);
    expect(p.titles).toEqual([f.link.title, f.prompt.title, f.prompt.title, f.palette.title, f.palette.title, "Second link"]);
    expect(p.plan.picks.map(pick => pick.part)).toEqual([null, null, "text", null, "swatches", null]);
    expect(p.destination).toMatch(/personal workspace/i);
    expect(p.expires).toBeGreaterThan(Date.now());
    expect(p.expires).toBeLessThanOrEqual(Date.now() + SETUP_PREVIEW_MS);
    expect(boardCount(f.store)).toBe(boardsBefore); // a preview writes nothing

    const { res, body } = await approve(cookie, p.requestId);
    const renewed = res.headers.get("set-cookie");
    expect(renewed?.split(";")[0] === cookie && renewed.includes("Max-Age=86400")).toBe(true);
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.setup).toMatchObject({ requestId: p.requestId, status: "waiting", count: 6, agentName: "Layout helper", client: "claude-code", result: null });
    const token = body.token;

    // Discovery: exactly one tool with strict, empty arguments.
    const A = await client(token);
    const { tools } = await A.listTools();
    expect(tools.map(t => t.name)).toEqual(["setup_workspace"]);
    expect(tools[0]!.inputSchema.properties ?? {}).toEqual({});
    expect(boardCount(f.store)).toBe(boardsBefore); // discovery writes nothing

    const first = await A.callTool({ name: "setup_workspace", arguments: {} });
    expect(first.isError).toBeFalsy();
    const result = parse(first);
    expect(result).toEqual({
      requestId: p.requestId, board: { id: expect.any(String), href: `/b/${result.board.id}` },
      canvas: { id: expect.any(String), href: `/canvas/${result.canvas.id}` }, added: 6, existing: 0,
    });
    expect(JSON.stringify(first)).not.toContain(f.prompt.title); // links and counts only, no item contents
    // Exactly one board, one blank canvas and six saves in selection order, whole vs part kept.
    expect(boardCount(f.store)).toBe(boardsBefore + 1);
    expect(canvasCount(f.store)).toBe(canvasesBefore + 1);
    expect(f.store.getBoard(result.board.id)!.title).toBe("Spring references");
    expect(f.store.listSaves(result.board.id).map(s => [s.itemId, s.part])).toEqual(f.plan.picks.map(x => [x.itemId, x.part]));
    expect(seam.inputs[0]).toEqual({
      requestId: p.requestId, approvalDigest: expect.stringMatching(/^[0-9a-f]{64}$/), expires: expect.any(Number),
      boardTitle: "Spring references", canvasTitle: "Spring layout", picks: f.plan.picks,
    });
    expect((seam.inputs[0] as CommitInput).expires).toBeLessThanOrEqual(Date.now() + SETUP_GRANT_MS);

    // Replay from the same client, then from a fresh client after the response was lost: same result, no second write.
    expect(parse(await A.callTool({ name: "setup_workspace", arguments: {} }))).toEqual(result);
    await A.close();
    const B = await client(token);
    expect(parse(await B.callTool({ name: "setup_workspace", arguments: {} }))).toEqual(result);
    await B.close();
    expect(seam.writes).toBe(1);
    expect(seam.phases).toEqual([["access", "picks"], ["access"], ["access"]]);
    expect(boardCount(f.store)).toBe(boardsBefore + 1);
    expect(canvasCount(f.store)).toBe(canvasesBefore + 1);

    // The owner can recover the result; the list never carries a credential.
    const raw = await (await owner(cookie, { action: "setupList" })).text();
    expect(raw).not.toContain(token);
    expect(JSON.parse(raw).setups).toEqual([{
      requestId: p.requestId, agentName: "Layout helper", client: "claude-code", boardTitle: "Spring references", canvasTitle: "Spring layout",
      count: 6, expires: expect.any(Number), status: "completed", result,
    }]);
    // Nothing else reached the canvas peer, the loopback API or the old adapter.
    expect(remote).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects arguments and other tool names without a write", async () => {
    const f = fixture();
    const cookie = session();
    const { body } = await approve(cookie, (await preview(cookie, f.plan)).requestId);
    const call = async (name: string, args: Record<string, unknown>) => (await rpc(body.token, "tools/call", { name, arguments: args })).json();
    for (const args of [{ boardId: "b_x" }, { canvasId: "c" }, { picks: [] }]) {
      expect((await call("setup_workspace", args)).result).toMatchObject({ isError: true });
    }
    for (const name of ["get_canvas", "create_board", "save_to_board", "create_canvas", "read_review", "place_item"]) {
      expect(JSON.stringify(await call(name, {}))).toMatch(/not found|Tool .* /i);
    }
    expect(seam.inputs).toHaveLength(0);
    expect((await list(cookie))[0]!.status).toBe("waiting");
  });

  it("leaves no partial setup when the write fails, and the same grant can retry", async () => {
    const f = fixture();
    const cookie = session();
    const { body } = await approve(cookie, (await preview(cookie, f.plan)).requestId);
    const boards = boardCount(f.store), canvases = canvasCount(f.store);
    seam.fail = () => { throw new Error("injected save failure"); };
    const failed = await (await rpc(body.token, "tools/call", { name: "setup_workspace", arguments: {} })).json();
    expect(failed.result).toMatchObject({ isError: true });
    expect(JSON.stringify(failed)).not.toContain("injected"); // internal errors are not echoed
    expect([boardCount(f.store), canvasCount(f.store)]).toEqual([boards, canvases]);
    expect((await list(cookie))[0]!).toMatchObject({ status: "waiting", result: null });
    seam.fail = null;
    const ok = await (await rpc(body.token, "tools/call", { name: "setup_workspace", arguments: {} })).json();
    expect(ok.result.isError).toBeFalsy();
    expect([boardCount(f.store), canvasCount(f.store)]).toEqual([boards + 1, canvases + 1]);
  });

  it("never silently recreates a completed result whose receipt is gone", async () => {
    const f = fixture();
    const cookie = session();
    const { body } = await approve(cookie, (await preview(cookie, f.plan)).requestId);
    const result = parse((await (await rpc(body.token, "tools/call", { name: "setup_workspace", arguments: {} })).json()).result);
    const boards = boardCount(f.store);
    seam.receipts.clear(); // the data layer lost its receipt
    const again = await (await rpc(body.token, "tools/call", { name: "setup_workspace", arguments: {} })).json();
    expect(again.result).toMatchObject({ isError: true });
    expect(boardCount(f.store)).toBe(boards);
    expect(seam.writes).toBe(1);
    expect((await list(cookie))[0]!).toMatchObject({ status: "completed", result });
  });

  it("approves a preview once, even with concurrent approvals", async () => {
    const f = fixture();
    const cookie = session();
    const { requestId } = await preview(cookie, f.plan);
    const both = await Promise.all([owner(cookie, { action: "setupApprove", requestId }), owner(cookie, { action: "setupApprove", requestId })]);
    expect(both.map(r => r.status).sort()).toEqual([200, 404]);
    expect((await owner(cookie, { action: "setupApprove", requestId })).status).toBe(404);
    expect(await list(cookie)).toHaveLength(1);
  });
});

describe("workspace setup: stale, missing and changed sources", () => {
  it("refuses missing items, unavailable parts and mismatched source saves at preview", async () => {
    const f = fixture();
    const cookie = session();
    const one = (pick: SetupPlan["picks"][number]) => owner(cookie, { action: "setupPreview", plan: { ...f.plan, picks: [pick] } });
    expect((await one({ itemId: "u_missing", part: null })).status).toBe(404);
    expect((await one({ itemId: f.link.id, part: "text" })).status).toBe(409);
    expect((await one({ itemId: f.palette.id, part: null, sourceSaveId: f.savedPart })).status).toBe(409); // save holds a part
    expect((await one({ itemId: f.prompt.id, part: "swatches", sourceSaveId: f.savedPart })).status).toBe(409);
    expect((await one({ itemId: f.palette.id, part: "swatches", sourceSaveId: "s_missing" })).status).toBe(409);
    expect(setupStatsForTests()).toMatchObject({ previews: 0, grants: 0 });
  });

  it("refuses an approval when an item changed after the preview, and consumes the preview", async () => {
    const f = fixture();
    const cookie = session();
    const { requestId } = await preview(cookie, f.plan);
    f.store.putItem({ ...f.prompt, title: "Same id, new content" } as StashItem);
    const res = await owner(cookie, { action: "setupApprove", requestId });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/preview again/i);
    expect((await owner(cookie, { action: "setupApprove", requestId })).status).toBe(404);
    expect(setupStatsForTests()).toMatchObject({ previews: 0, grants: 0 });
  });

  it.each([
    ["a replaced same-id item", (f: Fixture) => { f.store.putItem({ ...f.palette, canvas: { ...f.palette.canvas, parts: [] } } as StashItem); }],
    ["a removed source save", (f: Fixture) => { f.store.removeSaves([f.savedPart]); }],
    ["a deleted item", (f: Fixture) => { f.store.deleteItem(f.note.id); }],
  ])("marks the setup stale and writes nothing after %s", async (_what, change) => {
    const f = fixture();
    const cookie = session();
    const { body } = await approve(cookie, (await preview(cookie, f.plan)).requestId);
    change(f);
    const boards = boardCount(f.store), canvases = canvasCount(f.store);
    const res = await (await rpc(body.token, "tools/call", { name: "setup_workspace", arguments: {} })).json();
    expect(res.result).toMatchObject({ isError: true });
    expect(res.result.content[0].text).toMatch(/changed/i);
    expect([boardCount(f.store), canvasCount(f.store), seam.writes]).toEqual([boards, canvases, 0]);
    expect((await list(cookie))[0]!).toMatchObject({ status: "stale", result: null });
    expect((await rpc(body.token, "tools/list")).status).toBe(401); // stale is final: preview again
  });
});

describe("workspace setup: owners, roles and access", () => {
  it("keeps setups with their owner and never widens other credentials", async () => {
    const f = fixture();
    const one = session(), two = session();
    const p = await preview(one, f.plan);
    expect((await owner(two, { action: "setupApprove", requestId: p.requestId })).status).toBe(404);
    expect((await owner(two, { action: "setupCancel", requestId: p.requestId })).status).toBe(404);
    const { body } = await approve(one, p.requestId);
    expect(await list(two)).toEqual([]);
    expect((await owner(two, { action: "setupCancel", requestId: p.requestId })).status).toBe(404);

    // A setup token is not a connection, companion or review credential.
    expect((await worker(req({ action: "poll" }, { authorization: "Bearer " + body.token }))).status).toBe(401);
    expect((await GET(req(undefined, { cookie: one })).json()).connections).toEqual([]);

    // An existing pairing keeps its own inventory and never reaches setup_workspace.
    vi.stubEnv("STASH_WEB_PORT", "5910");
    const paired = await owner(one, { action: "create", name: "Old pairing", kind: "mcp", scope: { type: "library" } }).then(r => r.json());
    expect((await rpc(paired.token, "tools/call", { name: "setup_workspace", arguments: {} })).status).toBe(200);
    expect(remote).toHaveBeenCalledTimes(1);
    const tools = (remote.mock.calls[0]![2] as { tools: Set<string> }).tools;
    expect([...tools]).toEqual([...CONNECT_TOOLS]);
    expect(tools.size).toBe(30); // 29 + add_elements (2026-12-15)
    expect(tools.has("report_friction")).toBe(true);
    for (const name of ["view_frame","view_items","build_site","change_site","read_site","rebuild_site_section"]) expect(tools.has(name)).toBe(false);
    expect(tools.has("setup_workspace" as never)).toBe(false);
    expect(seam.inputs).toHaveLength(0);
    expect((await list(one))[0]!.status).toBe("waiting");
  });

  it("rejects loose input with no-store 400s", async () => {
    const f = fixture();
    const cookie = session();
    for (const body of [
      { action: "setupPreview", plan: { ...f.plan, extra: 1 } },
      { action: "setupPreview", plan: { ...f.plan, picks: [] } },
      { action: "setupPreview", plan: { ...f.plan, picks: [f.plan.picks[0], f.plan.picks[0]] } },
      { action: "setupPreview", plan: { ...f.plan, client: "grok" } },
      { action: "setupPreview", plan: { ...f.plan, boardTitle: " " } },
      { action: "setupApprove", requestId: "nothex" },
      { action: "setupCancel", requestId: hex(0xabcdef).toUpperCase() },
      { action: "setupList", owner: "someone" },
    ]) {
      const res = await owner(cookie, body);
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("keeps the Connect size cap and asks for a smaller selection", async () => {
    const f = fixture();
    const cookie = session();
    const picks = Array.from({ length: 400 }, (_, i) => ({ itemId: `u_${"x".repeat(40)}${i}`, part: null }));
    const res = await owner(cookie, { action: "setupPreview", plan: { ...f.plan, picks } });
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.json()).error).toMatch(/select fewer/i);
    expect((await owner(cookie, "not json")).status).toBe(400);
  });

  it("refuses non-loopback callers, other modes and BYOA off", async () => {
    const f = fixture();
    const cookie = session();
    const { requestId } = await preview(cookie, f.plan);
    const { body } = await approve(cookie, requestId);
    // A configured remote browser origin passes the general Connect gate, but setup stays loopback only.
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://studio.example.test");
    const remoteHeaders = { cookie, host: "studio.example.test", origin: "https://studio.example.test", "sec-fetch-site": "same-origin" };
    const remoteOwner = await POST(req({ action: "setupList" }, remoteHeaders, "https://studio.example.test/api/agent/connect"));
    expect(remoteOwner.status).toBe(403);
    const remoteMcp = await mcp(req({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { authorization: "Bearer " + body.token, host: "studio.example.test", origin: "https://studio.example.test" }, "https://studio.example.test/api/agent/connect/mcp"));
    expect([401, 403]).toContain(remoteMcp.status);
    vi.unstubAllEnvs(); vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open");
    expect((await rpc(body.token, "tools/list")).status).toBe(200);

    vi.stubEnv("STASH_ENABLE_BYOA", "0");
    expect((await owner(cookie, { action: "setupList" })).status).toBe(404);
    expect((await rpc(body.token, "tools/list")).status).toBe(404);
    vi.stubEnv("STASH_ENABLE_BYOA", "1");
    expect(seam.inputs).toHaveLength(0);
  });

  it("fails closed when the store instance behind the grant is gone", async () => {
    const f = fixture();
    const cookie = session();
    const { body } = await approve(cookie, (await preview(cookie, f.plan)).requestId);
    const { setupGrantStoreForTests } = await import("../../../src/agent-server/connect/setup-grants");
    setupGrantStoreForTests(body.setup.requestId, null);
    expect((await rpc(body.token, "tools/list")).status).toBe(401);
    expect(seam.inputs).toHaveLength(0);
  });
});

describe("workspace setup: cancel, expiry and restart", () => {
  it("cancels a pending preview and revokes a waiting grant, even while a call is queued", async () => {
    const f = fixture();
    const cookie = session();
    const first = await preview(cookie, f.plan);
    expect(await (await owner(cookie, { action: "setupCancel", requestId: first.requestId })).json()).toEqual({ cancelled: true });
    expect((await owner(cookie, { action: "setupApprove", requestId: first.requestId })).status).toBe(404);

    const { body } = await approve(cookie, (await preview(cookie, f.plan)).requestId);
    const A = await client(body.token);
    const hold = deferred(), entered = deferred();
    gate.hold = hold.promise; gate.entered = entered.resolve;
    const inFlight = A.callTool({ name: "setup_workspace", arguments: {} });
    await entered.promise;
    const queued = rpc(body.token, "tools/call", { name: "setup_workspace", arguments: {} });
    await vi.waitFor(() => expect(setupStatsForTests().queued).toBe(2));
    expect((await owner(cookie, { action: "setupCancel", requestId: body.setup.requestId })).status).toBe(200);
    hold.resolve();
    expect(await inFlight).toMatchObject({ isError: true });
    expect((await queued).status).toBe(401);
    expect(seam.writes).toBe(0);
    expect((await list(cookie))[0]!).toMatchObject({ status: "revoked", result: null });
    expect((await rpc(body.token, "tools/list")).status).toBe(401);
    await A.close().catch(() => {});
  });

  it("keeps a completed result after cancel but ends replay access", async () => {
    const f = fixture();
    const cookie = session();
    const { body } = await approve(cookie, (await preview(cookie, f.plan)).requestId);
    const result = parse((await (await rpc(body.token, "tools/call", { name: "setup_workspace", arguments: {} })).json()).result);
    expect((await owner(cookie, { action: "setupCancel", requestId: body.setup.requestId })).status).toBe(200);
    expect((await rpc(body.token, "tools/list")).status).toBe(401);
    expect((await list(cookie))[0]!).toMatchObject({ status: "completed", result });
  });

  it("expires previews and grants on a timer and keeps completed results", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const f = fixture();
    const cookie = session();
    const idle = await preview(cookie, f.plan);
    vi.advanceTimersByTime(SETUP_PREVIEW_MS + 1);
    expect(setupStatsForTests().previews).toBe(0);
    expect((await owner(session(), { action: "setupApprove", requestId: idle.requestId })).status).toBe(404);
    expect((await owner(cookie, { action: "setupApprove", requestId: idle.requestId })).status).toBe(410);

    const waiting = (await approve(cookie, (await preview(cookie, f.plan)).requestId)).body;
    const done = (await approve(cookie, (await preview(cookie, { ...f.plan, boardTitle: "Done" })).requestId)).body;
    const result = parse((await (await rpc(done.token, "tools/call", { name: "setup_workspace", arguments: {} })).json()).result);
    vi.advanceTimersByTime(SETUP_GRANT_MS + 1);
    for (const t of [waiting.token, done.token]) expect((await rpc(t, "tools/list")).status).toBe(401);
    const rows = await list(cookie);
    expect(rows.find(r => r.requestId === waiting.setup.requestId)).toMatchObject({ status: "expired", result: null });
    expect(rows.find(r => r.requestId === done.setup.requestId)).toMatchObject({ status: "completed", result });
    expect(seam.writes).toBe(1);
    vi.advanceTimersByTime(24 * 60 * 60_000 + 1);
    expect(setupStatsForTests().grants).toBe(0);
  });

  it("refuses an approval whose preview expired during the recheck with 410", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    const cookie = session();
    const { requestId } = await preview(cookie, f.plan);
    vi.setSystemTime(Date.now() + SETUP_PREVIEW_MS + 1); // no timer ran: the preview is still held but past its time
    expect((await owner(cookie, { action: "setupApprove", requestId })).status).toBe(410);
    expect(setupStatsForTests().grants).toBe(0);
  });

  it("never stores a preview or grant for a cancelled request", async () => {
    const f = fixture();
    const cookie = session();
    const ac = new AbortController(); ac.abort();
    expect((await owner(cookie, { action: "setupPreview", plan: f.plan }, ac.signal)).status).toBe(409);
    const { requestId } = await preview(cookie, f.plan);
    expect((await owner(cookie, { action: "setupApprove", requestId }, ac.signal)).status).toBe(409);
    expect(setupStatsForTests()).toMatchObject({ previews: 0, grants: 0 });
  });

  it("bounds previews and live grants per owner", async () => {
    const f = fixture();
    const cookie = session();
    const ids = [] as string[];
    for (let i = 0; i < 4; i++) ids.push((await preview(cookie, f.plan)).requestId);
    expect(setupStatsForTests().previews).toBe(3); // the oldest open preview gives way
    expect((await owner(cookie, { action: "setupApprove", requestId: ids[0]! })).status).toBe(404);
    for (const id of ids.slice(1)) await approve(cookie, id);
    const extra = await preview(cookie, f.plan);
    expect((await owner(cookie, { action: "setupApprove", requestId: extra.requestId })).status).toBe(429);
    expect(setupStatsForTests().previews).toBe(1); // a refused approval keeps the preview
  });

  it("tells the owner when the next slot opens if every setup has already finished", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const f = fixture();
    const cookie = session();
    for (let i = 0; i < 3; i++) {
      const { body } = await approve(cookie, (await preview(cookie, f.plan)).requestId);
      const completed = await rpc(body.token, "tools/call", { name: "setup_workspace", arguments: {} });
      expect((await completed.json()).result.isError).toBeFalsy();
      vi.advanceTimersByTime(60_000);
    }
    const { requestId } = await preview(cookie, f.plan);
    const refused = await owner(cookie, { action: "setupApprove", requestId });
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toMatch(/12 minutes/);
    vi.advanceTimersByTime(12 * 60_000);
    await approve(cookie, (await preview(cookie, f.plan)).requestId);
  });

  it("ends every grant on restart", async () => {
    const f = fixture();
    const cookie = session();
    const { body } = await approve(cookie, (await preview(cookie, f.plan)).requestId);
    expect((await rpc(body.token, "tools/list")).status).toBe(200);
    simulateSetupRestartForTests();
    expect((await rpc(body.token, "tools/list")).status).toBe(401);
    expect(await list(cookie)).toEqual([]);
  });
});
