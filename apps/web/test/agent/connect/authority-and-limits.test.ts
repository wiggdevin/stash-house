// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp } from "../../../src/app/api/agent/connect/mcp/route";
import { CONNECT_TOOLS, resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { startTestSync, fixtureGrant, withFixtureDoc } from "../../../../sync/test/fixture";
import { addCard, addText, createFrame, createSection, frameChildren, listItemNodes, LOCAL, ops, OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES, setLocked } from "@stash/doc";
import { encodeStateAsUpdate } from "yjs";
import { saveOfflineState } from "../../../src/canvas/useCanvasDoc";
import { makeConnectApi, type Rpc } from "./_harness";

const PORT = 5988;
const api = makeConnectApi({ GET, POST, mcp, origin: `http://127.0.0.1:${PORT}` });
const CANVASES = ["connect-authority", "connect-child-auth", "connect-cap", "connect-boundary", "connect-concurrent", "connect-nogrow", "connect-body", "connect-cards", "connect-cards-other", "connect-cards-big"] as const;
const [CANVAS, AUTH_CANVAS, CAP_CANVAS, BOUNDARY_CANVAS, CONCURRENT_CANVAS, NOGROW_CANVAS, BODY_CANVAS, CARD_CANVAS, CARD_OTHER, CARD_BIG] = CANVASES;

const ITEM = { id: "fixture-img-1", kind: "image", title: "Fixture Image", cover: { media: { root: "library", path: "media/fixture/img.jpg" }, width: 400, height: 300 }, payload: { media: { root: "library", path: "media/fixture/img.jpg" }, width: 400, height: 300 }, colors: ["#112233"], canvas: { parts: [] }, provenance: { source: "fixture", origin: "library" }, rights: { commercialUse: "unknown" } };
const BIG_ITEM = { id: "fixture-img-big", kind: "image", title: "Fixture Replacement ".padEnd(180, "Z"), cover: { media: { root: "library", path: "media/fixture/" + "long-path-".repeat(12) + "img.jpg" }, width: 1200, height: 900 }, payload: { media: { root: "library", path: "media/fixture/" + "long-path-".repeat(12) + "img.jpg" }, width: 1200, height: 900 }, colors: ["#112233", "#445566", "#778899", "#aabbcc", "#ddeeff"], canvas: { parts: Array.from({ length: 40 }, (_, i) => `assets[${i}]`) }, provenance: { source: "fixture", origin: "library" }, rights: { commercialUse: "unknown" } };
const KIT_ITEM = { id: "fixture-kit-1", kind: "design-kit", title: "Fixture Kit", cover: { media: { root: "library", path: "media/fixture/kit.jpg" }, width: 400, height: 300 }, colors: ["#112233"], canvas: { parts: ["palette", "prompt"] }, provenance: { source: "fixture", origin: "library" }, rights: { commercialUse: "unknown" } };
const ITEMS = new Map([ITEM, BIG_ITEM, KIT_ITEM].map((x) => [x.id, x]));

async function pair(scope: unknown) {
  const res = await api.owner(api.session(), { action: "create", name: "Test agent", kind: "mcp", scope });
  expect(res.status).toBe(200); return (await res.json()).token as string;
}
async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<Rpc> {
  const res = await api.callTool(token, name, args); expect(res.status).toBe(200); return (await res.json()) as Rpc;
}
async function ok(token: string, name: string, args: Record<string, unknown> = {}) {
  const d = await call(token, name, args); expect(d.error).toBeUndefined();
  const txt = d.result!.content![0]!.text!; expect(d.result!.isError, txt).not.toBe(true);
  return JSON.parse(txt.slice(txt.indexOf("{"))) as Record<string, any>;
}
async function refusal(token: string, name: string, args: Record<string, unknown>) {
  const d = await call(token, name, args); expect(d.result?.isError).toBe(true); return d.result!.content![0]!.text!;
}

let sync: Awaited<ReturnType<typeof startTestSync>>;
beforeAll(async () => {
  sync = await startTestSync({ dbPath: process.env.STASH_CANVAS_DB!, resolveItem: (id) => (ITEMS.get(id) ?? null) as never });
  const grants = new Map<string, ReturnType<typeof fixtureGrant>>(CANVASES.map((id) => [id, fixtureGrant(id)]));
  vi.stubGlobal("fetch", vi.fn(async (u: string) => {
    const m = String(u).match(/canvases\/([^/]+)\/sync-grant/);
    if (m) { const g = grants.get(decodeURIComponent(m[1]!))!; return Response.json({ token: g.token, documentName: g.name, expiresAt: g.expiresAt }); }
    const im = String(u).match(/\/items\/([^/?]+)/);
    if (im && ITEMS.has(decodeURIComponent(im[1]!))) return Response.json({ item: ITEMS.get(decodeURIComponent(im[1]!)) });
    return Response.json({ error: "not found" }, { status: 404 });
  }));
}, 30000);
afterAll(async () => { vi.unstubAllGlobals(); await sync?.stop(); });
beforeEach(() => { vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_WEB_PORT", String(PORT)); vi.stubEnv("STASH_SYNC_PORT", String(sync.port)); resetBrokerForTests(); });

describe("Connect authority & card tools", () => {
  it("enforces section/frame/child/locked ownership across place_item, palette, layout, move, resize, style & create_section", async () => {
    const t = await pair({ type: "canvas", canvasId: CANVAS });
    const ownSec = (await ok(t, "create_section", { name: "Agent sec", x: 1400, y: 0 })).sectionId as string;
    const { lockedSec, userSec, userCard } = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
      const lockedSec = createSection(doc, { name: "Locked", left: 0, top: 0, width: 500, height: 500 }, LOCAL);
      setLocked(doc, [lockedSec], true, LOCAL);
      const userSec = createSection(doc, { name: "User", left: 700, top: 0, width: 500, height: 500 }, LOCAL);
      const userCard = ops.placeItem(doc, { itemId: ITEM.id, itemKind: "image", x: 2000, y: 0, cache: { title: ITEM.title, cover: null, width: 400, height: 300 } }, LOCAL);
      return { lockedSec, userSec, userCard };
    });
    for (const parentId of [lockedSec, userSec, userCard]) {
      expect((await call(t, "add_card", { cardKind: "note", title: "X", parentId })).result?.isError).toBe(true);
      expect((await call(t, "place_item", { itemId: ITEM.id, parentId })).result?.isError).toBe(true);
    }
    expect((await call(t, "place_item", { itemId: ITEM.id, parentId: ownSec })).result?.isError).toBeFalsy();
    expect(await withFixtureDoc(sync.hocuspocus, CANVAS, (d) => listItemNodes(d).map((n) => n.parentId))).toEqual([null, ownSec]);

    // Child ownership & lock rules on AUTH_CANVAS.
    const ta = await pair({ type: "canvas", canvasId: AUTH_CANVAS });
    const f1 = (await ok(ta, "create_frame", { makeType: "board", presetId: "board-free", name: "F1" })).frameId as string;
    const { uText, pos } = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => {
      const id = addText(doc, { frameId: f1, text: "User", x: 33, y: 44, width: 180, height: 40, style: { color: "#123456" } }, LOCAL);
      const n = frameChildren(doc, f1).find((c) => c.id === id)!;
      return { uText: id, pos: { left: n.left, top: n.top } };
    });
    expect((await call(ta, "apply_palette", { frameId: f1, swatches: ["#ff0000", "#00ff00"] })).result?.isError).toBe(true);
    expect((await call(ta, "layout_frame", { frameId: f1, layout: "center" })).result?.isError).toBe(true);
    expect(await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (d) => { const n = frameChildren(d, f1).find((c) => c.id === uText) as any; return { color: n.color, left: n.left, top: n.top }; })).toEqual({ color: "#123456", ...pos });

    const f2 = (await ok(ta, "create_frame", { makeType: "board", presetId: "board-free", name: "F2" })).frameId as string;
    const lockChild = (await ok(ta, "add_text", { frameId: f2, text: "Locked" })).nodeId as string;
    const beforeChild = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => { setLocked(doc, [lockChild], true, LOCAL); const n = frameChildren(doc, f2).find((c) => c.id === lockChild)!; return { left: n.left, top: n.top }; });
    expect((await call(ta, "move_nodes", { nodeIds: [f2], dx: 120, dy: 80 })).result?.isError).toBe(true);
    expect(await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (d) => { const n = frameChildren(d, f2).find((c) => c.id === lockChild)!; return { left: n.left, top: n.top }; })).toEqual(beforeChild);

    const f3 = (await ok(ta, "create_frame", { makeType: "board", presetId: "board-free", name: "F3" })).frameId as string;
    const t3 = (await ok(ta, "add_text", { frameId: f3, text: "Inside locked", style: { color: "#222222" } })).nodeId as string;
    await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => setLocked(doc, [f3], true, LOCAL));
    for (const [tool, args] of [["move_nodes", { nodeIds: [t3], dx: 50, dy: 50 }], ["resize_node", { nodeId: t3, width: 420, height: 120 }], ["set_style", { nodeIds: [t3], style: { color: "#ff0000" } }]] as const) {
      expect((await call(ta, tool, args)).result?.isError).toBe(true);
    }

    const secId = (await ok(ta, "create_section", { name: "Will lock", x: 3000, y: 0 })).sectionId as string;
    const itId = (await ok(ta, "place_item", { itemId: ITEM.id, parentId: secId })).nodeId as string;
    await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => setLocked(doc, [secId], true, LOCAL));
    expect((await call(ta, "create_section", { name: "Escape", nodeIds: [itId] })).result?.isError).toBe(true);
    expect(await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (d) => listItemNodes(d).find((n) => n.id === itId)?.parentId)).toBe(secId);
  }, 30000);

  it("grants card tools to canvas pairings only, enforces card ownership/locks/cross-canvas isolation, and withholds destructive tools", async () => {
    const CARD_TOOLS = ["add_card", "update_card", "add_card_row", "set_card_row"];
    for (const n of CARD_TOOLS) expect(CONNECT_TOOLS as readonly string[]).toContain(n);
    const a = await pair({ type: "canvas", canvasId: CARD_CANVAS }), b = await pair({ type: "canvas", canvasId: CARD_CANVAS }), c = await pair({ type: "canvas", canvasId: CARD_OTHER });
    const listA = await api.toolsOf(a);
    for (const n of CARD_TOOLS) expect(listA).toContain(n);
    for (const n of ["remove_card_row", "remove_nodes", "generate_image"]) expect(listA).not.toContain(n);
    expect(await api.toolsOf(await pair({ type: "library" }))).toEqual(["get_board", "get_item", "get_selection", "list_boards", "report_friction", "search_library"]);

    const made = await ok(a, "add_card", { cardKind: "note", title: "Plan", body: "Draft 1" });
    expect((await ok(a, "update_card", { nodeId: made.nodeId, title: "Plan v2", body: "Draft 2" })).changed).toBe(true);
    const chk = await ok(a, "add_card", { cardKind: "checklist", title: "Todo", rows: [] });
    const rowId = (await ok(a, "add_card_row", { nodeId: chk.nodeId, text: "Ship" })).rowId as string;
    expect((await ok(a, "set_card_row", { nodeId: chk.nodeId, rowId, done: true })).changed).toBe(true);
    expect([made.card.x, made.card.y]).not.toEqual([chk.card.x, chk.card.y]);
    expect(await ok(b, "get_card", { nodeId: made.nodeId })).toMatchObject({ title: "Plan v2", mine: false });
    for (const [tool, args] of [["update_card", { nodeId: made.nodeId, title: "X" }], ["set_card_row", { nodeId: chk.nodeId, rowId, done: false }], ["add_card_row", { nodeId: chk.nodeId, text: "X" }]] as const) {
      expect(await refusal(b, tool, args)).toContain("only objects this pairing made");
    }
    for (const [tool, args] of [["remove_card_row", { nodeId: chk.nodeId, rowId }], ["remove_nodes", { nodeIds: [chk.nodeId] }], ["generate_image", { prompt: "cat" }]] as const) {
      const d = await call(a, tool, args);
      expect(d.error?.message ?? d.result?.content?.[0]?.text ?? "").toContain(`Tool ${tool} not found`);
    }
    await withFixtureDoc(sync.hocuspocus, CARD_CANVAS, (doc) => setLocked(doc, [chk.nodeId], true, LOCAL));
    expect(await refusal(a, "update_card", { nodeId: chk.nodeId, title: "x" })).toContain("is locked");
    expect(await refusal(c, "get_card", { nodeId: made.nodeId })).toContain("not found");
    const ownSec = (await ok(a, "create_section", { name: "Mine", x: 5000, y: 5000 })).sectionId as string;
    const lockedOwn = (await ok(a, "create_section", { name: "Mine locked", x: 7000, y: 5000 })).sectionId as string;
    const person = await withFixtureDoc(sync.hocuspocus, CARD_CANVAS, (doc) => { setLocked(doc, [lockedOwn], true, LOCAL); return createSection(doc, { left: 9000, top: 5000, name: "Theirs" }, LOCAL); });
    expect(await refusal(a, "add_card", { cardKind: "note", parentId: person })).toContain("only objects this pairing made");
    expect(await refusal(a, "add_card", { cardKind: "note", parentId: lockedOwn })).toContain("is locked");
    expect((await ok(a, "add_card", { cardKind: "note", title: "In sec", parentId: ownSec })).card.parentId).toBe(ownSec);
  }, 30000);
});

describe("Connect MCP body cap & canvas size cap", () => {
  it("handles escaped CJK at/over the 20,000-char text limit and refuses oversized HTTP bodies", async () => {
    const token = await pair({ type: "canvas", canvasId: BODY_CANVAS });
    const frameId = (await ok(token, "create_frame", { makeType: "board", presetId: "board-free", name: "Body" })).frameId as string;
    const escaped = (args: unknown) => mcp(new Request(api.mcpUrl, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_elements", arguments: args } }).replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token },
    }));
    const texts = (...lens: number[]) => lens.map((n) => ({ type: "text", text: "\u6f22".repeat(n) }));
    const atLimit = (await (await escaped({ frameId, elements: texts(10_000, 10_000) })).json()) as Rpc;
    expect(atLimit.result?.isError).toBeFalsy(); expect(JSON.parse(atLimit.result!.content![0]!.text!).added).toBe(2);
    const over = (await (await escaped({ frameId, elements: texts(10_000, 10_000, 1) })).json()) as Rpc;
    expect(over.result?.isError).toBe(true); expect(over.result!.content![0]!.text).toMatch(/split the batch/);
    expect((await escaped({ frameId, elements: texts(1), pad: "x".repeat(256 * 1024) })).status).toBe(400);
  }, 30000);

  it("enforces canvas size cap for growing writes, boundary crossing, concurrent serialization, offline save, and no-growth ops", async () => {
    const fill = (canvasId: string, target: number) => withFixtureDoc(sync.hocuspocus, canvasId, (doc) => {
      let i = 0; while (encodeStateAsUpdate(doc).byteLength <= target) addCard(doc, { cardKind: "note", title: `N${i++}`, body: "x".repeat(9_900) }, LOCAL);
      return encodeStateAsUpdate(doc).byteLength;
    });

    // Over cap: ticking & shrinking succeed; growing writes refuse.
    const t1 = await pair({ type: "canvas", canvasId: CAP_CANVAS });
    const f1 = (await ok(t1, "create_frame", { makeType: "board", presetId: "board-free", name: "F" })).frameId as string;
    const txtId = (await ok(t1, "add_text", { frameId: f1, text: "Hello world!" })).nodeId as string;
    const batch = { frameId: f1, elements: [{ type: "shape", shape: "rect", x: 0, y: 0, width: 50, height: 50 }, { type: "text", text: "Batch" }] };
    expect((await ok(t1, "add_elements", batch)).added).toBe(2);
    const listData = await ok(t1, "add_card", { cardKind: "checklist", title: "Tasks", rows: [{ text: "Check", done: false }] });
    await fill(CAP_CANVAS, OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES);
    expect((await call(t1, "set_card_row", { nodeId: listData.nodeId, rowId: listData.card.rows[0].rowId, done: true })).result?.isError).toBeFalsy();
    expect((await call(t1, "set_text", { nodeId: txtId, text: "Hi" })).result?.isError).toBeFalsy();
    for (const [tool, args] of [
      ["add_text", { frameId: f1, text: "y".repeat(4_000) }], ["add_layer", { frameId: f1, itemId: ITEM.id }],
      ["add_shape", { frameId: f1, shape: "rect", x: 10, y: 10, width: 100, height: 100 }], ["add_elements", batch],
      ["set_text", { nodeId: txtId, text: "z".repeat(4_000) }], ["set_card_row", { nodeId: listData.nodeId, rowId: listData.card.rows[0].rowId, text: "w".repeat(400) }],
      ["create_frame", { makeType: "board", presetId: "board-free", name: "Over" }], ["place_item", { itemId: ITEM.id }],
    ] as const) expect((await call(t1, tool, args)).result?.isError, tool).toBe(true);

    // Crossing from below: add_text, replace_image, same-length set_text.
    const t2 = await pair({ type: "canvas", canvasId: BOUNDARY_CANVAS });
    const f2 = (await ok(t2, "create_frame", { makeType: "board", presetId: "board-free", name: "B" })).frameId as string;
    const l2 = (await ok(t2, "add_layer", { frameId: f2, itemId: ITEM.id })).nodeId as string;
    const x2 = (await ok(t2, "add_text", { frameId: f2, text: "A".repeat(40) })).nodeId as string;
    await withFixtureDoc(sync.hocuspocus, BOUNDARY_CANVAS, (doc) => {
      let i = 0; while (encodeStateAsUpdate(doc).byteLength < OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - 10_500) addCard(doc, { cardKind: "note", title: `B${i++}`, body: "b".repeat(9_900) }, LOCAL);
      const rem = OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - encodeStateAsUpdate(doc).byteLength - 450;
      if (rem > 0) addCard(doc, { cardKind: "note", title: "Pad", body: "p".repeat(rem) }, LOCAL);
    });
    expect((await call(t2, "add_text", { frameId: f2, text: "q".repeat(1_500) })).result?.isError).toBe(true);
    expect((await call(t2, "replace_image", { nodeId: l2, itemId: BIG_ITEM.id })).result?.isError).toBe(true);
    await withFixtureDoc(sync.hocuspocus, BOUNDARY_CANVAS, (doc) => {
      (doc.getMap("artboards").get(x2) as any).set("name", "text");
      addCard(doc, { cardKind: "note", title: "Tight", body: "t".repeat(Math.max(0, OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - encodeStateAsUpdate(doc).byteLength + 10)) }, LOCAL);
    });
    expect((await call(t2, "set_text", { nodeId: x2, text: "B".repeat(40) })).result?.isError).toBe(true);

    // Concurrent pairings serialized per canvas so only one crosses the remaining room.
    const tA = await pair({ type: "canvas", canvasId: CONCURRENT_CANVAS }), tB = await pair({ type: "canvas", canvasId: CONCURRENT_CANVAS });
    await withFixtureDoc(sync.hocuspocus, CONCURRENT_CANVAS, (doc) => {
      let i = 0; while (encodeStateAsUpdate(doc).byteLength < OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - 20_000) addCard(doc, { cardKind: "note", title: `C${i++}`, body: "c".repeat(9_900) }, LOCAL);
      const gap = OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - encodeStateAsUpdate(doc).byteLength - 11_000;
      if (gap > 300) addCard(doc, { cardKind: "note", title: "Gap", body: "g".repeat(gap - 260) }, LOCAL);
    });
    const [rA, rB] = await Promise.all([call(tA, "add_card", { cardKind: "note", title: "A", body: "a".repeat(8_000) }), call(tB, "add_card", { cardKind: "note", title: "B", body: "b".repeat(8_000) })]);
    expect([!!rA.result?.isError, !!rB.result?.isError].filter(Boolean)).toHaveLength(1);
    expect(await withFixtureDoc(sync.hocuspocus, CONCURRENT_CANVAS, (d) => encodeStateAsUpdate(d).byteLength)).toBeLessThanOrEqual(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES);

    // No-growth apply_palette & repeated explode_node succeed over cap; adding new swatch refuses.
    const t4 = await pair({ type: "canvas", canvasId: NOGROW_CANVAS });
    const f4 = (await ok(t4, "create_frame", { makeType: "board", presetId: "board-free", name: "S" })).frameId as string;
    await ok(t4, "apply_palette", { frameId: f4, swatches: ["#112233", "#ffffff"], addSwatches: true });
    const kitId = (await ok(t4, "place_item", { itemId: KIT_ITEM.id })).nodeId as string;
    await ok(t4, "explode_node", { nodeId: kitId });
    await fill(NOGROW_CANVAS, OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES);
    expect((await call(t4, "apply_palette", { frameId: f4, swatches: ["#112233", "#ffffff"], addSwatches: true })).result?.isError).toBeFalsy();
    expect((await call(t4, "apply_palette", { frameId: f4, swatches: ["#112233", "#ffffff", "#abcdef"], addSwatches: true })).result?.isError).toBe(true);
    expect((await call(t4, "explode_node", { nodeId: kitId })).result?.isError).toBeFalsy();

    // Big card loop stops under offline cache limit across pairings.
    const tBig = await pair({ type: "canvas", canvasId: CARD_BIG });
    const rows = Array.from({ length: 100 }, (_, i) => ({ text: String(i).padEnd(200, "\u20ac") }));
    let ref = ""; for (let i = 0; i < 30 && !ref; i++) { const d = await call(tBig, "add_card", { cardKind: "checklist", title: "Big " + i, rows }); if (d.result?.isError) ref = d.result.content![0]!.text!; }
    expect(ref).toContain("canvas is too large for more cards from an outside agent");
    const state = await withFixtureDoc(sync.hocuspocus, CARD_BIG, (d) => encodeStateAsUpdate(d));
    expect(state.byteLength).toBeLessThanOrEqual(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES);
    const ls = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: { getItem: (k: string) => ls.get(k) ?? null, setItem: (k: string, v: string) => void ls.set(k, v), removeItem: (k: string) => void ls.delete(k) } });
    try { const { applyUpdate, Doc } = await import("yjs"); const d = new Doc(); applyUpdate(d, state); expect(saveOfflineState(CARD_BIG, d)).toBe(true); expect(ls.get("stash:canvas-state:" + CARD_BIG)!.length).toBeLessThan(2_000_000); }
    finally { vi.stubGlobal("window", undefined); }
    expect(await refusal(await pair({ type: "canvas", canvasId: CARD_BIG }), "add_card", { cardKind: "checklist", title: "More", rows })).toContain("canvas is too large");
  }, 60000);
});
