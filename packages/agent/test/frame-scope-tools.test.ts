/**
 * W1-D permission matrix, through TOOL_HANDLERS against a real Y doc. A frame the server granted at send time (the
 * run's `grantFrameIds`, resolved once from the canvas: live, explicitly selected, visible, not a site page view, not
 * a built site) lets the agent edit its unlocked direct layers in place. The raw selection keeps its strict meaning.
 *   in place, on node ids (get the new right): move_nodes, resize_node, set_style;
 *   in place, strict (no new right; fix batch 1, WARN 2): link_screens; animate_nodes keeps its own frame rule;
 *   on node ids, stricter default (no new right): explode_node, create_section (re-parents), remove_nodes (deletes);
 *   on a frame id (a layer is never a frame, so the right cannot apply; a frame reached only as context stays
 *     refused): add_text, add_layer, add_shape, apply_palette, layout_frame, export_frame, save_make, build_site,
 *     make_clip/render_clip/apply_recipe (clip make frame), render_motion.
 * The person's user origin is "local-user"; the agent is "agent:chat".
 */
import { addText, createCanvasDoc, createFrame, createSection, frameChildIds, pinLivePanel, placeItem, setLocked, setVisible, updateProblem } from "@stash/doc";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AGENT_ACTIVE_TOOL_NAMES } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { readConfig } from "../src/config";
import { buildServer } from "../src/mcp-main";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";

const U = "local-user" as const;
const MAKE = "m_" + "a".repeat(32);
const base = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};

/**
 * `grants` is the run's send-time frame grant list; by default the raw selection (the widest list a server could send),
 * so the edit-time checks are tested on their own.
 */
function ctxFor(doc: Y.Doc, selected: string[], mode: "open" | "google" = "open", grants: string[] = selected): { ctx: ToolContext; calls: string[] } {
  const calls: string[] = [];
  const config = readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }) });
  const ctx: ToolContext = {
    config: { ...config, mode, grantFrameIds: grants },
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    async api(path) {
      calls.push(path);
      return new Response(JSON.stringify({ error: "not reachable in this test" }), { status: 500 });
    },
  };
  return { ctx, calls };
}

type Kind = "ad" | "app-screen" | "motion";
const PRESET: Record<Kind, string> = { ad: "ad-square", "app-screen": "app-iphone", motion: "motion-wide" };

/** Frame F (layers f1, f2), frame G (layer g1), target screen T, a root card; every node made by the person. */
function canvas(kind: Kind) {
  const doc = createCanvasDoc();
  const frame = (x: number, name: string) => createFrame(doc, { makeType: kind, presetId: PRESET[kind], name, x, y: 0, ...(kind === "app-screen" ? { makeId: MAKE } : {}) }, U);
  const F = frame(0, "F");
  const f1 = addText(doc, { frameId: F, width: 200, height: 40, text: "one" }, U);
  const f2 = addText(doc, { frameId: F, x: 0, y: 100, width: 200, height: 40, text: "two" }, U);
  const G = frame(4000, "G");
  const g1 = addText(doc, { frameId: G, width: 200, height: 40, text: "other" }, U);
  const T = frame(8000, "T");
  const card = placeItem(doc, { itemId: "u_" + "b".repeat(32), itemKind: "image", x: 0, y: 4000 }, U);
  return { doc, F, f1, f2, G, g1, T, card };
}
type Canvas = ReturnType<typeof canvas>;

const snap = (doc: Y.Doc) => JSON.stringify(doc.getMap("artboards").toJSON());

interface InPlace {
  name: string;
  kind: Kind;
  /** Call the tool on node `id` (in frame `frameId`). */
  run: (ctx: ToolContext, c: Canvas, id: string, frameId: string) => Promise<unknown>;
  /** The write it made, read from the doc. */
  wrote: (doc: Y.Doc, id: string) => unknown;
  google: boolean;
  /** True for the three tools that get the frame grant (move, resize, style). */
  widened: boolean;
}
const NOT_SELECTED = /was not made by this agent and is not selected/;
const attr = (doc: Y.Doc, id: string, k: string) => (doc.getMap("artboards").get(id) as Y.Map<unknown>).get(k);

const IN_PLACE: InPlace[] = [
  { name: "move_nodes", kind: "ad", run: (ctx, _c, id) => H.move_nodes(ctx, { nodeIds: [id], dx: 25, dy: 0 }), wrote: (d, id) => attr(d, id, "left"), google: true, widened: true },
  { name: "resize_node", kind: "ad", run: (ctx, _c, id) => H.resize_node(ctx, { nodeId: id, width: 321, height: 40 }), wrote: (d, id) => attr(d, id, "width"), google: true, widened: true },
  { name: "set_style", kind: "ad", run: (ctx, _c, id) => H.set_style(ctx, { nodeIds: [id], style: { color: "#FF0000" } }), wrote: (d, id) => attr(d, id, "color"), google: true, widened: true },
  { name: "link_screens", kind: "app-screen", run: (ctx, c, id) => H.link_screens(ctx, { links: [{ nodeId: id, toFrameId: c.T }] }), wrote: (d, id) => attr(d, id, "linkTo"), google: true, widened: false },
  { name: "animate_nodes", kind: "motion", run: (ctx, _c, id, frameId) => H.animate_nodes(ctx, { frameId, preset: "fade-up", nodeIds: [id] }), wrote: (d, id) => JSON.stringify(attr(d, id, "anim") ?? null), google: false, widened: false },
];

describe.each(IN_PLACE)("$name on a direct layer of a selected frame", (t) => {
  async function refused(c: Canvas, selected: string[], id: string, frameId: string, msg: RegExp = NOT_SELECTED, mode: "open" | "google" = "open", grants: string[] = selected) {
    const before = snap(c.doc);
    const { ctx } = ctxFor(c.doc, selected, mode, grants);
    await expect(t.run(ctx, c, id, frameId)).rejects.toThrow(msg);
    expect(snap(c.doc)).toBe(before);
  }

  it.runIf(t.name !== "link_screens")("is allowed when the frame itself is selected", async () => {
    const c = canvas(t.kind);
    const before = t.wrote(c.doc, c.f1);
    await t.run(ctxFor(c.doc, [c.F]).ctx, c, c.f1, c.F);
    expect(t.wrote(c.doc, c.f1)).not.toEqual(before);
  });

  it.runIf(t.name === "link_screens")("keeps the strict rule: a layer of a selected frame is refused (fix batch 1, WARN 2)", async () => {
    const c = canvas(t.kind);
    await refused(c, [c.F], c.f1, c.F);
  });

  it.runIf(t.widened)("is refused when the frame was not granted at send (missing then, restored mid-run)", async () => {
    const c = canvas(t.kind);
    // The raw selection still names the frame; the run's send-time list does not.
    await refused(c, [c.F], c.f1, c.F, NOT_SELECTED, "open", []);
  });

  it.runIf(t.widened)("is refused for a layer of a hidden frame, even when the frame id is in the grant list", async () => {
    const c = canvas(t.kind);
    setVisible(c.doc, [c.F], false, U);
    await refused(c, [c.F], c.f1, c.F);
  });

  it.runIf(t.widened)("is refused for a layer of a site page view, even when its id is in the grant list", async () => {
    const s = siteCanvas(false);
    (s.doc.getMap("artboards").get(s.S) as Y.Map<unknown>).set("sitePage", "programs");
    await refusedIn(s.doc, [s.S], s.s1);
  });

  it.runIf(t.widened)("is refused for a layer of a built site frame (Built and Source are local view state: both tabs)", async () => {
    const s = siteCanvas(true);
    await refusedIn(s.doc, [s.S], s.s1);
  });

  it.runIf(t.widened)("is allowed for a layer of a site frame that has no build yet (source only)", async () => {
    const s = siteCanvas(false);
    const before = t.wrote(s.doc, s.s1);
    await t.run(ctxFor(s.doc, [s.S]).ctx, s as unknown as Canvas, s.s1, s.S);
    expect(t.wrote(s.doc, s.s1)).not.toEqual(before);
  });

  async function refusedIn(doc: Y.Doc, selected: string[], id: string) {
    const before = snap(doc);
    await expect(t.run(ctxFor(doc, selected).ctx, { doc } as Canvas, id, selected[0]!)).rejects.toThrow(NOT_SELECTED);
    expect(snap(doc)).toBe(before);
  }

  it("is refused with nothing selected", async () => {
    const c = canvas(t.kind);
    await refused(c, [], c.f1, c.F);
  });

  it("is refused for a layer of another frame", async () => {
    const c = canvas(t.kind);
    await refused(c, [c.F], c.g1, c.G);
  });

  it("is refused for a sibling when only a child is selected (the frame is context only)", async () => {
    const c = canvas(t.kind);
    await refused(c, [c.f1], c.f2, c.F);
  });

  it("is refused when only a pinned panel of the frame is selected", async () => {
    const c = canvas(t.kind);
    const p = pinLivePanel(c.doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [c.F], x: 0, y: -3000, name: "Tide" }, U);
    await refused(c, [p], c.f1, c.F);
  });

  it("is refused for a locked layer", async () => {
    const c = canvas(t.kind);
    setLocked(c.doc, [c.f1], true, U);
    await refused(c, [c.F], c.f1, c.F, /is locked\./);
  });

  it("is refused for a layer of a locked frame", async () => {
    const c = canvas(t.kind);
    setLocked(c.doc, [c.F], true, U);
    // The tools without the frame grant (animate_nodes' own rule, link_screens' strict one) refuse with the old words.
    await refused(c, [c.F], c.f1, c.F, t.widened ? /is in locked frame/ : NOT_SELECTED);
  });

  it("is refused for a grandchild", async () => {
    const c = canvas(t.kind);
    (c.doc.getMap("artboards").get(c.f2) as Y.Map<unknown>).set("parentId", c.f1);
    expect(frameChildIds(c.doc, c.F)).toEqual([c.f1]);
    await refused(c, [c.F], c.f2, c.F, t.name === "animate_nodes" ? /is not a layer of motion frame/ : NOT_SELECTED);
    // Selecting its parent layer as well gives nothing: only a frame grants its children.
    await refused(c, [c.F, c.f1], c.f2, c.F, t.name === "animate_nodes" ? /is not a layer of motion frame/ : NOT_SELECTED);
  });

  it("is refused for a frame's layer when only its section is selected", async () => {
    const c = canvas(t.kind);
    const S = createSection(c.doc, { left: 0, top: 0, width: 40000, height: 40000, name: "S" }, U);
    (c.doc.getMap("artboards").get(c.F) as Y.Map<unknown>).set("parentId", S);
    await refused(c, [S], c.f1, c.F);
  });

  it.runIf(t.google)("is refused in Google mode (the fences stay), even with the frame in the grant list", async () => {
    const c = canvas(t.kind);
    await refused(c, [c.F], c.f1, c.F, NOT_SELECTED, "google", [c.F]);
  });
});

/** Site frame S with one text layer s1; `built` gives it a make (a built site). */
function siteCanvas(built: boolean) {
  const doc = createCanvasDoc();
  const S = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, ...(built ? { makeId: MAKE } : {}) }, U);
  const s1 = addText(doc, { frameId: S, width: 200, height: 40, text: "hero" }, U);
  return { doc, S, s1 };
}

describe("a mixed list on the widened tools writes nothing", () => {
  it.each([
    ["move_nodes", (ctx: ToolContext, ids: string[]) => H.move_nodes(ctx, { nodeIds: ids, dx: 25, dy: 0 }), "left"],
    ["set_style", (ctx: ToolContext, ids: string[]) => H.set_style(ctx, { nodeIds: ids, style: { color: "#FF0000" } }), "color"],
  ] as const)("%s: an eligible layer plus a layer of an unselected frame (resize_node takes one id)", async (_n, run, key) => {
    const c = canvas("ad");
    const before = attr(c.doc, c.f1, key);
    const all = snap(c.doc);
    await expect(run(ctxFor(c.doc, [c.F]).ctx, [c.f1, c.g1])).rejects.toThrow(NOT_SELECTED);
    expect(attr(c.doc, c.f1, key)).toBe(before);
    expect(snap(c.doc)).toBe(all);
  });
});

describe("Google mode through the real MCP dispatch", () => {
  it.each([
    ["move_nodes", { nodeIds: ["F1"], dx: 25, dy: 0 }],
    ["resize_node", { nodeId: "F1", width: 321, height: 40 }],
  ] as const)("%s on a layer of a selected, granted frame is refused", async (name, args) => {
    const c = canvas("ad");
    const { ctx } = ctxFor(c.doc, [c.F], "google", [c.F]);
    ctx.config = { ...ctx.config, tools: new Set(AGENT_ACTIVE_TOOL_NAMES) };
    const before = snap(c.doc);
    const server = buildServer(ctx);
    const client = new Client({ name: "fixture", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(a);
      await client.connect(b);
      const input = JSON.parse(JSON.stringify(args).replaceAll("F1", c.f1));
      const r = await client.callTool({ name, arguments: input });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toMatch(NOT_SELECTED);
      expect(snap(c.doc)).toBe(before);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("two peers: the check runs on the agent's replica, not on the sync server", () => {
  // Known open-mode residual (fix batch 1, BLOCK 2; docs/CONTRACT.md): the sync server's validator checks no lock,
  // owner or selection, so a teammate's lock that the agent's replica has not seen yet does not stop the agent's write.
  it("a teammate locks the frame after the agent's local check: both writes land", async () => {
    const c = canvas("ad");
    const server = new Y.Doc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(c.doc));
    const mate = new Y.Doc();
    Y.applyUpdate(mate, Y.encodeStateAsUpdate(server));
    const left = attr(c.doc, c.f1, "left") as number;

    const agentFrom = Y.encodeStateVector(c.doc);
    await H.move_nodes(ctxFor(c.doc, [c.F]).ctx, { nodeIds: [c.f1], dx: 25, dy: 0 });
    const mateFrom = Y.encodeStateVector(mate);
    setLocked(mate, [c.F], true, U);

    const lock = Y.encodeStateAsUpdate(mate, mateFrom);
    expect(updateProblem(server, lock)).toBeNull();
    Y.applyUpdate(server, lock);
    const move = Y.encodeStateAsUpdate(c.doc, agentFrom);
    // The validator the sync server runs (apps/sync verifyUpdate) accepts the move against the locked frame.
    expect(updateProblem(server, move)).toBeNull();
    Y.applyUpdate(server, move);

    expect(attr(server, c.F, "locked")).toBe(true);
    expect(attr(server, c.f1, "left")).toBe(left + 25);
  });
});

describe("tools that keep the stricter default", () => {
  it("remove_nodes: a layer of a selected frame is not deleted", async () => {
    const c = canvas("ad");
    const before = snap(c.doc);
    const out = (await H.remove_nodes(ctxFor(c.doc, [c.F]).ctx, { nodeIds: [c.f1] })) as { removed: string[]; refused: string[] };
    expect(out).toMatchObject({ removed: [], refused: [c.f1] });
    expect(snap(c.doc)).toBe(before);
  });

  it("create_section: a layer of a selected frame is not moved into another parent", async () => {
    const c = canvas("ad");
    const before = snap(c.doc);
    await expect(H.create_section(ctxFor(c.doc, [c.F]).ctx, { name: "Out", nodeIds: [c.f1] })).rejects.toThrow(/not made by this agent and is not selected/);
    expect(snap(c.doc)).toBe(before);
  });

  it("explode_node: a layer of a selected frame is not exploded", async () => {
    const c = canvas("ad");
    await expect(H.explode_node(ctxFor(c.doc, [c.F]).ctx, { nodeId: c.f1 })).rejects.toThrow(/not made by this agent and is not selected/);
  });
});

describe("tools that act on a frame id: a frame reached only through a child stays refused", () => {
  const FRAME_TOOLS: [string, (ctx: ToolContext, frameId: string) => Promise<unknown>][] = [
    ["add_text", (ctx, frameId) => H.add_text(ctx, { frameId, text: "x" })],
    ["add_shape", (ctx, frameId) => H.add_shape(ctx, { frameId, shape: "rect", x: 0, y: 0, width: 10, height: 10 })],
    ["add_elements", (ctx, frameId) => H.add_elements(ctx, { frameId, elements: [{ type: "shape", shape: "rect", x: 0, y: 0, width: 10, height: 10 }, { type: "text", text: "x" }] })],
    ["add_layer", (ctx, frameId) => H.add_layer(ctx, { frameId, itemId: "u_" + "b".repeat(32) })],
    ["apply_palette", (ctx, frameId) => H.apply_palette(ctx, { frameId, swatches: ["#112233"] })],
    ["layout_frame", (ctx, frameId) => H.layout_frame(ctx, { frameId, layout: "grid" })],
    ["export_frame", (ctx, frameId) => H.export_frame(ctx, { frameId, format: "png" })],
    ["save_make", (ctx, frameId) => H.save_make(ctx, { frameId })],
  ];

  it.each(FRAME_TOOLS)("%s", async (_name, run) => {
    const c = canvas("ad");
    const before = snap(c.doc);
    const { ctx, calls } = ctxFor(c.doc, [c.f1]);
    await expect(run(ctx, c.F)).rejects.toThrow(/not made by this agent and is not selected/);
    expect(snap(c.doc)).toBe(before);
    expect(calls).toEqual([]);
  });
});

describe("the send-time grant list bound (verify R1)", () => {
  it("keeps every frame a valid selection can hold (200), and no more", () => {
    const ids = Array.from({ length: 205 }, (_, i) => `f${i}`);
    const config = readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }), STASH_AGENT_FRAME_GRANTS: JSON.stringify(ids) });
    expect(config.grantFrameIds).toEqual(ids.slice(0, 200));
  });
});
