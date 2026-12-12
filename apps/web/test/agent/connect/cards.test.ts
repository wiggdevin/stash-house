// @vitest-environment node
// Connect card tools: an outside MCP client on a paired canvas makes and edits its own note and checklist cards.
// Real route and real remoteMcp; the sync server is a test one and the grant endpoint is stubbed.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp } from "../../../src/app/api/agent/connect/mcp/route";
import { CONNECT_TOOLS, resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { startTestSync, fixtureGrant, withFixtureDoc } from "../../../../sync/test/fixture";
import { createSection, LOCAL, OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES, setLocked } from "@stash/doc";
import { encodeStateAsUpdate } from "yjs";
import { saveOfflineState } from "../../../src/canvas/useCanvasDoc";

const CARD_TOOLS = ["add_card", "update_card", "add_card_row", "set_card_row"];
const LIBRARY_TOOLS = ["get_board", "get_item", "get_selection", "list_boards", "search_library"];
const url = "http://127.0.0.1:5910/api/agent/connect";
const CANVAS = "connect-cards";
const OTHER = "connect-cards-other";
const BIG = "connect-cards-big";
type Rpc = { result?: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] }; error?: { code: number; message: string } };

function req(body?: unknown, headers: Record<string, string> = {}) {
  return new Request(url, { ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } });
}
const session = () => GET(req()).headers.get("set-cookie")!.split(";")[0]!;
async function pair(scope: unknown): Promise<string> {
  const res = await POST(req({ action: "create", name: "Outside agent", kind: "mcp", scope }, { cookie: session() }));
  expect(res.status).toBe(200);
  return (await res.json()).token as string;
}
async function rpc(token: string, method: string, params: unknown): Promise<{ status: number; data: Rpc }> {
  const res = await mcp(req({ jsonrpc: "2.0", id: 1, method, params }, { authorization: "Bearer " + token }));
  return { status: res.status, data: res.status === 200 ? ((await res.json()) as Rpc) : {} };
}
const list = async (token: string) => (await rpc(token, "tools/list", {})).data.result!.tools!.map((t) => t.name).sort();
async function call(token: string, name: string, args: unknown): Promise<Rpc> {
  const { status, data } = await rpc(token, "tools/call", { name, arguments: args });
  expect(status).toBe(200);
  return data;
}
async function ok(token: string, name: string, args: unknown) {
  const data = await call(token, name, args);
  expect(data.error).toBeUndefined();
  const text = data.result!.content![0]!.text;
  expect(data.result!.isError, text).not.toBe(true);
  return JSON.parse(text.slice(text.indexOf("{"))) as Record<string, any>;
}

/** A refused tool call's message. */
async function refusal(token: string, name: string, args: unknown): Promise<string> {
  const data = await call(token, name, args);
  expect(data.result?.isError).toBe(true);
  return data.result!.content![0]!.text;
}

let sync: Awaited<ReturnType<typeof startTestSync>>;
beforeAll(async () => {
  sync = await startTestSync({ dbPath: process.env.STASH_CANVAS_DB! });
  const grants = new Map([CANVAS, OTHER, BIG].map((id) => [id, fixtureGrant(id)]));
  // The route asks the web API for a canvas grant; this test has no web server.
  vi.stubGlobal("fetch", vi.fn(async (u: string) => {
    const grant = grants.get(decodeURIComponent(String(u).match(/canvases\/([^/]+)\/sync-grant/)![1]!))!;
    return Response.json({ token: grant.token, documentName: grant.name, expiresAt: grant.expiresAt });
  }));
}, 30000);
afterAll(async () => { vi.unstubAllGlobals(); await sync?.stop(); });
beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_WEB_PORT", "5910"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
  resetBrokerForTests();
});

describe("Connect card tools", () => {
  it("grants the four card tools to a canvas pairing and none to a library pairing", async () => {
    for (const n of CARD_TOOLS) expect(CONNECT_TOOLS as readonly string[]).toContain(n);
    const canvas = await list(await pair({ type: "canvas", canvasId: CANVAS }));
    for (const n of CARD_TOOLS) expect(canvas).toContain(n);
    for (const n of ["remove_card_row", "remove_nodes", "generate_image"]) expect(canvas).not.toContain(n);
    expect(await list(await pair({ type: "library" }))).toEqual(LIBRARY_TOOLS);
  });

  it("lets a connection edit only the cards it made", async () => {
    const a = await pair({ type: "canvas", canvasId: CANVAS }), b = await pair({ type: "canvas", canvasId: CANVAS });
    const made = await ok(a, "add_card", { cardKind: "note", title: "Plan", body: "First draft" });
    const nodeId = made.nodeId as string;
    expect((await ok(a, "update_card", { nodeId, title: "Plan v2", body: "Second draft" })).changed).toBe(true);
    const list = await ok(a, "add_card", { cardKind: "checklist", title: "Todo", rows: [] });
    const rowId = (await ok(a, "add_card_row", { nodeId: list.nodeId, text: "Ship it" })).rowId as string;
    expect((await ok(a, "set_card_row", { nodeId: list.nodeId, rowId, done: true })).changed).toBe(true);
    // Connect sends no visible band, so add_card finds a free spot itself: finite and not on top of the note.
    for (const c of [made.card, list.card]) for (const k of ["x", "y"]) expect(Number.isFinite(c[k])).toBe(true);
    expect([made.card.x, made.card.y]).not.toEqual([list.card.x, list.card.y]);

    const note = await ok(b, "get_card", { nodeId });
    expect(note).toMatchObject({ title: "Plan v2", body: "Second draft", mine: false });
    const checklist = await ok(b, "get_card", { nodeId: list.nodeId });
    expect(checklist.rows).toEqual([{ rowId, text: "Ship it", done: true }]);

    for (const [name, args] of [["update_card", { nodeId, title: "Hijacked" }], ["set_card_row", { nodeId: list.nodeId, rowId, done: false }], ["add_card_row", { nodeId: list.nodeId, text: "Extra" }]] as const) {
      const refused = await call(b, name, args);
      expect(refused.result!.isError).toBe(true);
      expect(refused.result!.content![0]!.text).toContain("was not made by this agent and is not selected");
    }
    expect(await ok(b, "get_card", { nodeId })).toMatchObject({ title: "Plan v2", body: "Second draft" });
    const after = await ok(a, "get_card", { nodeId: list.nodeId });
    expect(after).toMatchObject({ mine: true, rowCount: 1 });
    expect(after.rows).toEqual([{ rowId, text: "Ship it", done: true }]);
  }, 30000);

  it("still withholds row removal, node removal and generation", async () => {
    const a = await pair({ type: "canvas", canvasId: CANVAS });
    const card = await ok(a, "add_card", { cardKind: "checklist", title: "Keep", rows: [{ text: "Row" }] });
    for (const [name, args] of [
      ["remove_card_row", { nodeId: card.nodeId, rowId: card.card.rows[0].rowId }],
      ["remove_nodes", { nodeIds: [card.nodeId] }],
      ["generate_image", { prompt: "a cat" }],
    ] as const) {
      const data = await call(a, name, args);
      const message = data.error?.message ?? data.result?.content?.[0]?.text ?? "";
      expect(message).toContain(`Tool ${name} not found`);
    }
    expect((await ok(a, "get_card", { nodeId: card.nodeId })).rowCount).toBe(1);
  }, 30000);
});

describe("Connect card limits (fix round 1)", () => {
  it("refuses a locked card its own connection made", async () => {
    const a = await pair({ type: "canvas", canvasId: CANVAS });
    const { nodeId } = await ok(a, "add_card", { cardKind: "checklist", title: "Mine", rows: [{ text: "one" }] });
    await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => setLocked(doc, [nodeId], true, LOCAL));
    expect(await refusal(a, "update_card", { nodeId, title: "x" })).toContain("is locked");
    expect(await refusal(a, "add_card_row", { nodeId, text: "two" })).toContain("is locked");
    expect(await ok(a, "get_card", { nodeId })).toMatchObject({ title: "Mine", rowCount: 1, locked: true });
  }, 30000);

  it("keeps two canvas grants apart", async () => {
    const a = await pair({ type: "canvas", canvasId: CANVAS }), c = await pair({ type: "canvas", canvasId: OTHER });
    const mine = await ok(a, "add_card", { cardKind: "note", title: "On canvas A" });
    const theirs = await ok(c, "add_card", { cardKind: "note", title: "On canvas B" });
    expect(await refusal(c, "update_card", { nodeId: mine.nodeId, title: "x" })).toContain("not found");
    expect(await refusal(a, "update_card", { nodeId: theirs.nodeId, title: "x" })).toContain("not found");
    expect(await refusal(c, "get_card", { nodeId: mine.nodeId })).toContain("not found");
    expect(await ok(a, "get_card", { nodeId: mine.nodeId })).toMatchObject({ title: "On canvas A" });
    expect(await ok(c, "get_card", { nodeId: theirs.nodeId })).toMatchObject({ title: "On canvas B" });
  }, 30000);

  it("adds a card only to a section it may edit: own yes, a person's or a locked one no", async () => {
    const a = await pair({ type: "canvas", canvasId: CANVAS });
    const own = (await ok(a, "create_section", { name: "Mine", x: 5000, y: 5000 })).sectionId as string;
    const lockedOwn = (await ok(a, "create_section", { name: "Mine, locked", x: 7000, y: 5000 })).sectionId as string;
    const person = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
      setLocked(doc, [lockedOwn], true, LOCAL);
      return createSection(doc, { left: 9000, top: 5000, name: "Theirs" }, LOCAL);
    });
    expect(await refusal(a, "add_card", { cardKind: "note", parentId: person })).toContain("was not made by this agent and is not selected");
    expect(await refusal(a, "add_card", { cardKind: "note", parentId: lockedOwn })).toContain("is locked");
    const card = await ok(a, "add_card", { cardKind: "note", title: "In my section", parentId: own });
    expect(card.card.parentId).toBe(own);
    const parents = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) =>
      [...doc.getMap("artboards").values(), ...doc.getMap("sections").values()].map((n) => (n as { parentId?: string }).parentId ?? null));
    expect(parents.filter((p) => p === person || p === lockedOwn)).toEqual([]);
  }, 30000);

  it("stops outside card writes before the canvas outgrows the offline cache, across pairings", async () => {
    const a = await pair({ type: "canvas", canvasId: BIG });
    // 100 rows of 200 three-byte characters: about 60 KB per call, under the route's 64 KB body limit.
    const rows = Array.from({ length: 100 }, (_, i) => ({ text: String(i).padEnd(200, "\u20ac") }));
    let refused = "";
    for (let i = 0; i < 30 && !refused; i++) {
      const data = await call(a, "add_card", { cardKind: "checklist", title: "Big " + i, rows });
      if (data.result?.isError) refused = data.result.content![0]!.text;
    }
    expect(refused).toContain("canvas is too large for more cards from an outside agent");
    const state = await withFixtureDoc(sync.hocuspocus, BIG, (doc) => encodeStateAsUpdate(doc));
    // Post-write cap refuses the write that would cross OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES instead of overshooting.
    expect(state.byteLength).toBeLessThanOrEqual(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES);
    expect(state.byteLength).toBeGreaterThan(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - 70_000);
    // The real offline cache writer still saves this canvas (fake storage: this file runs in node).
    const store = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } });
    try {
      const { applyUpdate, Doc } = await import("yjs");
      const doc = new Doc();
      applyUpdate(doc, state);
      expect(saveOfflineState(BIG, doc)).toBe(true);
      expect(store.get("stash:canvas-state:" + BIG)!.length).toBeLessThan(2_000_000);
    } finally { vi.stubGlobal("window", undefined); }
    // A fresh pairing (a new 120 call budget) is refused too: the cap is per canvas.
    const b = await pair({ type: "canvas", canvasId: BIG });
    expect(await refusal(b, "add_card", { cardKind: "checklist", title: "One more", rows })).toContain("canvas is too large");
  }, 60000);
});
