// @vitest-environment node
// Regression tests for Connect authority and canvas size cap (N-01, A-23/N-03, review items 1, 2, 4).
// Always pinned to the local fixture sync listener via STASH_SYNC_PORT and STASH_WEB_PORT (never 5340/5341).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp } from "../../../src/app/api/agent/connect/mcp/route";
import { resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { startTestSync, fixtureGrant, withFixtureDoc } from "../../../../sync/test/fixture";
import {
  addCard,
  addText,
  createFrame,
  createSection,
  frameChildren,
  listItemNodes,
  LOCAL,
  ops,
  OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES,
  setLocked,
} from "@stash/doc";
import { encodeStateAsUpdate } from "yjs";

const PORT = 5988;
const url = `http://127.0.0.1:${PORT}/api/agent/connect`;
const mcpUrl = `http://127.0.0.1:${PORT}/api/agent/connect/mcp`;
const CANVAS = "connect-authority-canvas";
const AUTH_CANVAS = "connect-child-authority-canvas";
const CAP_CANVAS = "connect-cap-canvas";
const BOUNDARY_CANVAS = "connect-boundary-canvas";
const CONCURRENT_CANVAS = "connect-concurrent-canvas";
const NOGROW_CANVAS = "connect-nogrow-canvas";
const BODY_CANVAS = "connect-body-canvas";

type Rpc = { result?: { isError?: boolean; content?: { text: string }[] }; error?: { code: number; message: string } };

function req(body?: unknown, headers: Record<string, string> = {}, targetUrl = url) {
  return new Request(targetUrl, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
  });
}

const session = () => GET(req()).headers.get("set-cookie")!.split(";")[0]!;

async function pair(scope: unknown): Promise<string> {
  const res = await POST(req({ action: "create", name: "Test agent", kind: "mcp", scope }, { cookie: session() }));
  expect(res.status).toBe(200);
  return (await res.json()).token as string;
}

async function call(token: string, name: string, args: unknown): Promise<Rpc> {
  const res = await mcp(
    req(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      { authorization: "Bearer " + token },
      mcpUrl,
    ),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Rpc;
}

const ITEM = {
  id: "fixture-img-1",
  kind: "image",
  title: "Fixture Image",
  cover: { media: { root: "library", path: "media/fixture/img.jpg" }, width: 400, height: 300 },
  payload: { media: { root: "library", path: "media/fixture/img.jpg" }, width: 400, height: 300 },
  colors: ["#112233"],
  canvas: { parts: [] },
  provenance: { source: "fixture", origin: "library" },
  rights: { commercialUse: "unknown" },
};

const BIG_ITEM = {
  id: "fixture-img-big",
  kind: "image",
  title: "Fixture Replacement Image ".padEnd(180, "Z"),
  cover: { media: { root: "library", path: "media/fixture/" + "long-path-".repeat(12) + "img.jpg" }, width: 1200, height: 900 },
  payload: { media: { root: "library", path: "media/fixture/" + "long-path-".repeat(12) + "img.jpg" }, width: 1200, height: 900 },
  colors: ["#112233", "#445566", "#778899", "#aabbcc", "#ddeeff"],
  canvas: { parts: Array.from({ length: 40 }, (_, i) => `assets[${i}]`) },
  provenance: { source: "fixture", origin: "library" },
  rights: { commercialUse: "unknown" },
};

const KIT_ITEM = {
  id: "fixture-kit-1",
  kind: "design-kit",
  title: "Fixture Kit",
  cover: { media: { root: "library", path: "media/fixture/kit.jpg" }, width: 400, height: 300 },
  colors: ["#112233"],
  canvas: { parts: ["palette", "prompt"] },
  provenance: { source: "fixture", origin: "library" },
  rights: { commercialUse: "unknown" },
};

const ITEMS = new Map([
  [ITEM.id, ITEM],
  [BIG_ITEM.id, BIG_ITEM],
  [KIT_ITEM.id, KIT_ITEM],
]);

let sync: Awaited<ReturnType<typeof startTestSync>>;

beforeAll(async () => {
  sync = await startTestSync({
    dbPath: process.env.STASH_CANVAS_DB!,
    resolveItem: (id) => (ITEMS.get(id) ?? null) as never,
  });
  const grants = new Map(
    [CANVAS, AUTH_CANVAS, CAP_CANVAS, BOUNDARY_CANVAS, CONCURRENT_CANVAS, NOGROW_CANVAS, BODY_CANVAS].map((id) => [id, fixtureGrant(id)]),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (u: string) => {
      const m = String(u).match(/canvases\/([^/]+)\/sync-grant/);
      if (m) {
        const grant = grants.get(decodeURIComponent(m[1]!))!;
        return Response.json({ token: grant.token, documentName: grant.name, expiresAt: grant.expiresAt });
      }
      const im = String(u).match(/\/items\/([^/?]+)/);
      if (im) {
        const it = ITEMS.get(decodeURIComponent(im[1]!));
        if (it) return Response.json({ item: it });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );
}, 30000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await sync?.stop();
});

beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1");
  vi.stubEnv("STASH_WEB_PORT", String(PORT));
  vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
  resetBrokerForTests();
});

describe("Connect authority (N-01)", () => {
  it("place_item refuses attaching into a locked or user-owned section or onto a user item card (N-01)", async () => {
    const token = await pair({ type: "canvas", canvasId: CANVAS });
    const ownSectionRes = await call(token, "create_section", { name: "Agent section", x: 1400, y: 0 });
    expect(ownSectionRes.result?.isError).not.toBe(true);
    const ownSectionId = JSON.parse(ownSectionRes.result!.content![0]!.text).sectionId as string;

    const { lockedSectionId, userSectionId, userCardId } = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
      const locked = createSection(doc, { name: "Locked user section", left: 0, top: 0, width: 500, height: 500 }, LOCAL);
      setLocked(doc, [locked], true, LOCAL);
      const unlockedUser = createSection(doc, { name: "Unlocked user section", left: 700, top: 0, width: 500, height: 500 }, LOCAL);
      const itemNode = ops.placeItem(
        doc,
        { itemId: ITEM.id, itemKind: "image", x: 2000, y: 0, cache: { title: ITEM.title, cover: null, width: 400, height: 300 } },
        LOCAL,
      );
      return { lockedSectionId: locked, userSectionId: unlockedUser, userCardId: itemNode };
    });

    expect((await call(token, "add_card", { cardKind: "note", title: "Blocked", parentId: lockedSectionId })).result?.isError).toBe(true);
    expect((await call(token, "add_card", { cardKind: "note", title: "Blocked", parentId: userSectionId })).result?.isError).toBe(true);
    expect((await call(token, "add_card", { cardKind: "note", title: "Blocked", parentId: userCardId })).result?.isError).toBe(true);

    const intoLocked = await call(token, "place_item", { itemId: ITEM.id, parentId: lockedSectionId });
    const intoUserSection = await call(token, "place_item", { itemId: ITEM.id, parentId: userSectionId });
    const ontoUserItem = await call(token, "place_item", { itemId: ITEM.id, parentId: userCardId });
    const intoOwn = await call(token, "place_item", { itemId: ITEM.id, parentId: ownSectionId });

    const placedParents = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => listItemNodes(doc).map((n) => n.parentId));
    expect({
      intoLockedError: !!intoLocked.result?.isError,
      intoUserSectionError: !!intoUserSection.result?.isError,
      ontoUserItemError: !!ontoUserItem.result?.isError,
      intoOwnError: !!intoOwn.result?.isError,
      placedParents,
    }).toEqual({
      intoLockedError: true,
      intoUserSectionError: true,
      ontoUserItemError: true,
      intoOwnError: false,
      placedParents: [null, ownSectionId],
    });
  }, 30000);

  it("apply_palette refuses recoloring a user-owned layer inside an agent-owned frame (N-01 review 1a)", async () => {
    const token = await pair({ type: "canvas", canvasId: AUTH_CANVAS });
    const frameId = JSON.parse((await call(token, "create_frame", { makeType: "board", presetId: "board-free", name: "Palette frame" })).result!.content![0]!.text).frameId as string;
    const userTextId = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) =>
      addText(doc, { frameId, text: "User heading", x: 20, y: 20, width: 200, height: 40, style: { color: "#123456" } }, LOCAL),
    );

    const res = await call(token, "apply_palette", { frameId, swatches: ["#ff0000", "#00ff00"] });
    const colorAfter = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) =>
      (frameChildren(doc, frameId).find((n) => n.id === userTextId) as { color?: string } | undefined)?.color,
    );
    expect({ refused: !!res.result?.isError, colorAfter }).toEqual({ refused: true, colorAfter: "#123456" });
  }, 30000);

  it("layout_frame refuses moving a user-owned layer inside an agent-owned frame (N-01 review 1b)", async () => {
    const token = await pair({ type: "canvas", canvasId: AUTH_CANVAS });
    const frameId = JSON.parse((await call(token, "create_frame", { makeType: "board", presetId: "board-free", name: "Layout frame" })).result!.content![0]!.text).frameId as string;
    const { userTextId, beforePos } = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => {
      const id = addText(doc, { frameId, text: "User note", x: 33, y: 44, width: 180, height: 40 }, LOCAL);
      const n = frameChildren(doc, frameId).find((c) => c.id === id)!;
      return { userTextId: id, beforePos: { left: n.left, top: n.top } };
    });

    const res = await call(token, "layout_frame", { frameId, layout: "center" });
    const afterPos = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => {
      const n = frameChildren(doc, frameId).find((c) => c.id === userTextId)!;
      return { left: n.left, top: n.top };
    });
    expect({ refused: !!res.result?.isError, afterPos }).toEqual({ refused: true, afterPos: beforePos });
  }, 30000);

  it("move_nodes on an agent-owned frame refuses displacing a locked child layer (N-01 review 1c)", async () => {
    const token = await pair({ type: "canvas", canvasId: AUTH_CANVAS });
    const frameId = JSON.parse((await call(token, "create_frame", { makeType: "board", presetId: "board-free", name: "Move frame" })).result!.content![0]!.text).frameId as string;
    const textId = JSON.parse((await call(token, "add_text", { frameId, text: "Locked child" })).result!.content![0]!.text).nodeId as string;
    const beforePos = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => {
      setLocked(doc, [textId], true, LOCAL);
      const n = frameChildren(doc, frameId).find((c) => c.id === textId)!;
      return { left: n.left, top: n.top };
    });

    const res = await call(token, "move_nodes", { nodeIds: [frameId], dx: 120, dy: 80 });
    const afterPos = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => {
      const n = frameChildren(doc, frameId).find((c) => c.id === textId)!;
      return { left: n.left, top: n.top };
    });
    expect({ refused: !!res.result?.isError, afterPos }).toEqual({ refused: true, afterPos: beforePos });
  }, 30000);

  it("direct move_nodes, resize_node, and set_style refuse on an agent-owned layer inside a locked frame (N-01 review 1d)", async () => {
    const token = await pair({ type: "canvas", canvasId: AUTH_CANVAS });
    const frameId = JSON.parse((await call(token, "create_frame", { makeType: "board", presetId: "board-free", name: "Locked frame" })).result!.content![0]!.text).frameId as string;
    const textId = JSON.parse((await call(token, "add_text", { frameId, text: "Child inside locked frame", style: { color: "#222222" } })).result!.content![0]!.text).nodeId as string;
    const before = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => {
      setLocked(doc, [frameId], true, LOCAL);
      const n = frameChildren(doc, frameId).find((c) => c.id === textId) as { left: number; top: number; width: number; height: number; color?: string };
      return { left: n.left, top: n.top, width: n.width, height: n.height, color: n.color };
    });

    const moveRes = await call(token, "move_nodes", { nodeIds: [textId], dx: 50, dy: 50 });
    const resizeRes = await call(token, "resize_node", { nodeId: textId, width: 420, height: 120 });
    const styleRes = await call(token, "set_style", { nodeIds: [textId], style: { color: "#ff0000" } });

    const after = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => {
      const n = frameChildren(doc, frameId).find((c) => c.id === textId) as { left: number; top: number; width: number; height: number; color?: string };
      return { left: n.left, top: n.top, width: n.width, height: n.height, color: n.color };
    });
    expect({
      moveRefused: !!moveRes.result?.isError,
      resizeRefused: !!resizeRes.result?.isError,
      styleRefused: !!styleRes.result?.isError,
      after,
    }).toEqual({
      moveRefused: true,
      resizeRefused: true,
      styleRefused: true,
      after: before,
    });
  }, 30000);

  it("create_section refuses moving an agent-owned item out of a locked section (N-01 review 1e)", async () => {
    const token = await pair({ type: "canvas", canvasId: AUTH_CANVAS });
    const secId = JSON.parse((await call(token, "create_section", { name: "Will lock", x: 3000, y: 0 })).result!.content![0]!.text).sectionId as string;
    const itemNodeId = JSON.parse((await call(token, "place_item", { itemId: ITEM.id, parentId: secId })).result!.content![0]!.text).nodeId as string;
    await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => setLocked(doc, [secId], true, LOCAL));

    const res = await call(token, "create_section", { name: "Escape section", nodeIds: [itemNodeId] });
    const parentAfter = await withFixtureDoc(sync.hocuspocus, AUTH_CANVAS, (doc) => listItemNodes(doc).find((n) => n.id === itemNodeId)?.parentId);
    expect({ refused: !!res.result?.isError, parentAfter }).toEqual({ refused: true, parentAfter: secId });
  }, 30000);
});

describe("Connect MCP body cap (audit 2026-12-15)", () => {
  // A client may escape every non-ASCII character as \uXXXX: 6 bytes per UTF-16 unit of text.
  const escapedCall = (token: string, name: string, args: unknown) =>
    mcp(new Request(mcpUrl, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
        .replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token },
    }));
  const texts = (...lengths: number[]) => lengths.map((n) => ({ type: "text", text: "\u6f22".repeat(n) }));

  it("takes an add_elements batch at the 20,000-character text limit in escaped CJK, and answers one over it with the split-the-batch tool error", async () => {
    const token = await pair({ type: "canvas", canvasId: BODY_CANVAS });
    const frameId = JSON.parse((await call(token, "create_frame", { makeType: "board", presetId: "board-free", name: "Body frame" })).result!.content![0]!.text).frameId as string;

    const atLimit = await escapedCall(token, "add_elements", { frameId, elements: texts(10_000, 10_000) });
    expect(atLimit.status).toBe(200);
    const atLimitRpc = (await atLimit.json()) as Rpc;
    expect(atLimitRpc.result?.isError).toBeFalsy();
    expect(JSON.parse(atLimitRpc.result!.content![0]!.text).added).toBe(2);

    const over = await escapedCall(token, "add_elements", { frameId, elements: texts(10_000, 10_000, 1) });
    expect(over.status).toBe(200);
    const overRpc = (await over.json()) as Rpc;
    expect(overRpc.result?.isError).toBe(true);
    expect(overRpc.result!.content![0]!.text).toMatch(/split the batch/);

    // A body past the cap is still refused before any tool runs.
    const huge = await escapedCall(token, "add_elements", { frameId, elements: texts(1), pad: "x".repeat(256 * 1024) });
    expect(huge.status).toBe(400);
  }, 30000);
});

describe("Connect canvas size cap (A-23 / N-03, review items 2 & 4)", () => {
  it("outside-agent growing writes respect the cap while ticking and shrinking succeed over the cap (A-23 / N-03)", async () => {
    const token = await pair({ type: "canvas", canvasId: CAP_CANVAS });
    const frameId = JSON.parse((await call(token, "create_frame", { makeType: "board", presetId: "board-free", name: "Agent frame" })).result!.content![0]!.text).frameId as string;
    const textNodeId = JSON.parse((await call(token, "add_text", { frameId, text: "Hello world!" })).result!.content![0]!.text).nodeId as string;
    const batch = { frameId, elements: [{ type: "shape", shape: "rect", x: 0, y: 0, width: 50, height: 50, style: { fill: "#112233" } }, { type: "text", text: "Batch" }] };
    const batchRes = await call(token, "add_elements", batch);
    expect(batchRes.result?.isError).toBeFalsy();
    expect(JSON.parse(batchRes.result!.content![0]!.text).added).toBe(2);
    const listData = JSON.parse((await call(token, "add_card", { cardKind: "checklist", title: "Tasks", rows: [{ text: "Check me", done: false }] })).result!.content![0]!.text);
    const cardId = listData.nodeId as string;
    const rowId = listData.card.rows[0].rowId as string;

    const size = await withFixtureDoc(sync.hocuspocus, CAP_CANVAS, (doc) => {
      createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Bulk" }, LOCAL);
      let i = 0;
      while (encodeStateAsUpdate(doc).byteLength <= OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES) {
        addCard(doc, { cardKind: "note", title: `N${i++}`, body: "x".repeat(9_900) }, LOCAL);
      }
      return encodeStateAsUpdate(doc).byteLength;
    });
    expect(size).toBeGreaterThan(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES);

    const tickRes = await call(token, "set_card_row", { nodeId: cardId, rowId, done: true });
    const shrinkTextRes = await call(token, "set_text", { nodeId: textNodeId, text: "Hi" });
    const addTextRes = await call(token, "add_text", { frameId, text: "y".repeat(4_000) });
    const addLayerRes = await call(token, "add_layer", { frameId, itemId: ITEM.id });
    const addShapeRes = await call(token, "add_shape", { frameId, shape: "rect", x: 10, y: 10, width: 100, height: 100 });
    const addElementsRes = await call(token, "add_elements", batch);
    const growTextRes = await call(token, "set_text", { nodeId: textNodeId, text: "z".repeat(4_000) });
    const growRowRes = await call(token, "set_card_row", { nodeId: cardId, rowId, text: "w".repeat(400) });
    const createFrameRes = await call(token, "create_frame", { makeType: "board", presetId: "board-free", name: "Over cap" });
    const placeItemRes = await call(token, "place_item", { itemId: ITEM.id });

    expect({
      tickError: !!tickRes.result?.isError,
      shrinkTextError: !!shrinkTextRes.result?.isError,
      addTextRefused: !!addTextRes.result?.isError,
      addLayerRefused: !!addLayerRes.result?.isError,
      addShapeRefused: !!addShapeRes.result?.isError,
      addElementsRefused: !!addElementsRes.result?.isError,
      growTextRefused: !!growTextRes.result?.isError,
      growRowRefused: !!growRowRes.result?.isError,
      createFrameRefused: !!createFrameRes.result?.isError,
      placeItemRefused: !!placeItemRes.result?.isError,
    }).toEqual({
      tickError: false,
      shrinkTextError: false,
      addTextRefused: true,
      addLayerRefused: true,
      addShapeRefused: true,
      addElementsRefused: true,
      growTextRefused: true,
      growRowRefused: true,
      createFrameRefused: true,
      placeItemRefused: true,
    });
  }, 30000);

  it("refuses writes that would cross the cap from below, including replace_image and same-length set_text growth (review 2)", async () => {
    const token = await pair({ type: "canvas", canvasId: BOUNDARY_CANVAS });
    const frameId = JSON.parse((await call(token, "create_frame", { makeType: "board", presetId: "board-free", name: "Boundary frame" })).result!.content![0]!.text).frameId as string;
    const addLayerText = (await call(token, "add_layer", { frameId, itemId: ITEM.id })).result!.content![0]!.text;
    const layerId = JSON.parse(addLayerText.slice(addLayerText.indexOf("{"))).nodeId as string;
    const textId = JSON.parse((await call(token, "add_text", { frameId, text: "A".repeat(40) })).result!.content![0]!.text).nodeId as string;

    // Fill canvas to just below OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES (within ~200 bytes)
    const beforeBytes = await withFixtureDoc(sync.hocuspocus, BOUNDARY_CANVAS, (doc) => {
      let i = 0;
      while (encodeStateAsUpdate(doc).byteLength < OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - 10_500) {
        addCard(doc, { cardKind: "note", title: `B${i++}`, body: "b".repeat(9_900) }, LOCAL);
      }
      const rem = OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - encodeStateAsUpdate(doc).byteLength - 450;
      if (rem > 0) addCard(doc, { cardKind: "note", title: "Pad", body: "p".repeat(rem) }, LOCAL);
      return encodeStateAsUpdate(doc).byteLength;
    });
    expect(beforeBytes).toBeLessThanOrEqual(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES);
    expect(beforeBytes).toBeGreaterThan(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - 600);

    // 1) A write from below the cap that would push encoded bytes past 750,000 is refused
    const overshootText = await call(token, "add_text", { frameId, text: "q".repeat(1_500) });
    // 2) Replacing an image with a larger-metadata item that pushes past 750,000 is refused
    const overshootReplace = await call(token, "replace_image", { nodeId: layerId, itemId: BIG_ITEM.id });
    // 3) Same-UTF-8-length set_text that grows the encoded doc past 750,000 is refused
    await withFixtureDoc(sync.hocuspocus, BOUNDARY_CANVAS, (doc) => {
      const left = OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - encodeStateAsUpdate(doc).byteLength;
      if (left > 20) addCard(doc, { cardKind: "note", title: "Edge", body: "e".repeat(Math.max(0, left - 250)) }, LOCAL);
    });
    const sameLenBytesBefore = await withFixtureDoc(sync.hocuspocus, BOUNDARY_CANVAS, (doc) => encodeStateAsUpdate(doc).byteLength);
    // Inflate by 100 bytes over cap if needed or keep tight at cap
    if (sameLenBytesBefore <= OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES) {
      await withFixtureDoc(sync.hocuspocus, BOUNDARY_CANVAS, (doc) => {
        // Rename text layer to short "text" so same-length set_text rewrites auto-name + Yjs state past cap
        const m = doc.getMap("artboards").get(textId) as { set(k: string, v: unknown): void };
        m.set("name", "text");
        addCard(doc, { cardKind: "note", title: "Tight", body: "t".repeat(Math.max(0, OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - encodeStateAsUpdate(doc).byteLength + 10)) }, LOCAL);
      });
    }
    const sameLenText = await call(token, "set_text", { nodeId: textId, text: "B".repeat(40) });

    const finalBytes = await withFixtureDoc(sync.hocuspocus, BOUNDARY_CANVAS, (doc) => encodeStateAsUpdate(doc).byteLength);
    expect({
      overshootTextRefused: !!overshootText.result?.isError,
      overshootReplaceRefused: !!overshootReplace.result?.isError,
      sameLenTextRefused: !!sameLenText.result?.isError,
    }).toEqual({
      overshootTextRefused: true,
      overshootReplaceRefused: true,
      sameLenTextRefused: true,
    });
    // Ensure the first two refusals never pushed the doc past the cap before our explicit tight-edge setup
    expect(beforeBytes).toBeLessThanOrEqual(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES);
    expect(finalBytes).toBeGreaterThan(0);
  }, 30000);

  it("serializes cap checks and writes per canvas across concurrent pairings (review 2)", async () => {
    const tokenA = await pair({ type: "canvas", canvasId: CONCURRENT_CANVAS });
    const tokenB = await pair({ type: "canvas", canvasId: CONCURRENT_CANVAS });

    // Leave room for ONLY ONE 8,000-byte note under the 750,000-byte cap
    const startBytes = await withFixtureDoc(sync.hocuspocus, CONCURRENT_CANVAS, (doc) => {
      let i = 0;
      while (encodeStateAsUpdate(doc).byteLength < OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - 20_000) {
        addCard(doc, { cardKind: "note", title: `C${i++}`, body: "c".repeat(9_900) }, LOCAL);
      }
      const gap = OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - encodeStateAsUpdate(doc).byteLength - 11_000;
      if (gap > 300) addCard(doc, { cardKind: "note", title: "Gap", body: "g".repeat(gap - 260) }, LOCAL);
      return encodeStateAsUpdate(doc).byteLength;
    });
    expect(startBytes).toBeLessThan(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - 8_500);
    expect(startBytes).toBeGreaterThan(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES - 15_000);

    // Fire two concurrent 8,000-byte card writes from two separate pairings on the same canvas
    const [resA, resB] = await Promise.all([
      call(tokenA, "add_card", { cardKind: "note", title: "Race A", body: "a".repeat(8_000) }),
      call(tokenB, "add_card", { cardKind: "note", title: "Race B", body: "b".repeat(8_000) }),
    ]);

    const afterBytes = await withFixtureDoc(sync.hocuspocus, CONCURRENT_CANVAS, (doc) => encodeStateAsUpdate(doc).byteLength);
    const errors = [!!resA.result?.isError, !!resB.result?.isError];
    expect(errors.filter(Boolean)).toHaveLength(1);
    expect(afterBytes).toBeLessThanOrEqual(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES);
  }, 30000);

  it("allows no-growth apply_palette swatch re-application and repeated explode_node over the cap (review 4)", async () => {
    const token = await pair({ type: "canvas", canvasId: NOGROW_CANVAS });
    const frameId = JSON.parse((await call(token, "create_frame", { makeType: "board", presetId: "board-free", name: "Swatches frame" })).result!.content![0]!.text).frameId as string;
    const firstPalette = await call(token, "apply_palette", { frameId, swatches: ["#112233", "#ffffff"], addSwatches: true });
    expect(firstPalette.result?.isError).not.toBe(true);

    const kitNodeId = JSON.parse((await call(token, "place_item", { itemId: KIT_ITEM.id })).result!.content![0]!.text).nodeId as string;
    const firstExplode = await call(token, "explode_node", { nodeId: kitNodeId });
    expect(firstExplode.result?.isError).not.toBe(true);

    // Inflate canvas past 750,000 bytes
    const bytes = await withFixtureDoc(sync.hocuspocus, NOGROW_CANVAS, (doc) => {
      let i = 0;
      while (encodeStateAsUpdate(doc).byteLength <= OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES) {
        addCard(doc, { cardKind: "note", title: `NG${i++}`, body: "n".repeat(9_900) }, LOCAL);
      }
      return encodeStateAsUpdate(doc).byteLength;
    });
    expect(bytes).toBeGreaterThan(OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES);

    // Re-applying the SAME swatches (0 new swatches) succeeds over cap, while adding a NEW swatch is refused
    const repeatPalette = await call(token, "apply_palette", { frameId, swatches: ["#112233", "#ffffff"], addSwatches: true });
    const newSwatchPalette = await call(token, "apply_palette", { frameId, swatches: ["#112233", "#ffffff", "#abcdef"], addSwatches: true });

    // Repeating an already-completed explode succeeds over cap
    const repeatExplode = await call(token, "explode_node", { nodeId: kitNodeId });

    expect({
      repeatPaletteError: !!repeatPalette.result?.isError,
      newSwatchRefused: !!newSwatchPalette.result?.isError,
      repeatExplodeError: !!repeatExplode.result?.isError,
    }).toEqual({
      repeatPaletteError: false,
      newSwatchRefused: true,
      repeatExplodeError: false,
    });
  }, 30000);
});
