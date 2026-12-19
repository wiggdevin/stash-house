// @vitest-environment node
import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
/**
 * W1-D: a frame is a scope, on the server. The doc-to-focus step (canvasFocus, pure, on an in-memory doc), the note
 * (focusNote) and buildInspiration with a stub reader; then one case through the real chat route over a real sync
 * server with a fake CLI (nothing reaches a model, nothing spends). No library media: text layers and empty frames
 * only, so this file also runs with STASH_CI_NO_LIBRARY=1.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatEvent, ChatRequest } from "@stash/schema";
import { FAKE, ndjson, post, tempStore } from "./helpers";

const dir = tempStore("frame-focus");
const { addText, createCanvasDoc, createFrame, pinLivePanel, setLocked, setShot, setVisible } = await import("@stash/doc");
const { buildInspiration, canvasFocus, focusNote, DIGEST_MAX_FRAME_CHARS, DIGEST_MAX_LAYERS } = await import("@/agent-server/inspiration");
const { startSyncServer } = await import("../../../../sync/src/server");
const chat = await import("@/app/api/agent/chat/route");
const { settleJobs } = await import("@/agent-server/state");

const U = "local-user" as const;

function canvas() {
  const doc = createCanvasDoc();
  const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Spring ad", x: 0, y: 0 }, U);
  const f1 = addText(doc, { frameId: F, width: 300, height: 60, text: "Headline" }, U);
  const f2 = addText(doc, { frameId: F, width: 300, height: 60, text: "Sub" }, U);
  const E = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", name: "Shot 1", x: 3000, y: 0 }, U);
  setShot(doc, E, { shotCaption: "She opens the door", shotType: "close" }, U);
  return { doc, F, f1, f2, E };
}

const req = (selectedNodeIds: string[]): ChatRequest =>
  ({ scope: { type: "canvas", canvasId: "c" }, message: "make it warmer", context: { surface: "canvas", selectedNodeIds, itemIds: [] } }) as ChatRequest;

describe("canvasFocus (pure, in-memory doc)", () => {
  it("a selected frame: scope, layers with their text, and every layer id", () => {
    const c = canvas();
    const f = canvasFocus(c.doc, [c.F])!;
    expect(f.scope).toEqual({ frames: [{ id: c.F, name: "Spring ad", makeType: "ad", layers: 2 }], frameCount: 1, via: "selected", others: 0 });
    expect(f.frames).toEqual([
      { id: c.F, name: "Spring ad", makeType: "ad", makeId: null, locked: false, layersEditable: true, layerCount: 2, layers: [{ id: c.f1, type: "text", text: "Headline" }, { id: c.f2, type: "text", text: "Sub" }] },
    ]);
    expect(f.layerIds).toEqual([c.f1, c.f2]);
    expect(f.grantFrameIds).toEqual([c.F]);
  });

  it("an empty storyboard shot carries its shot fields, clipped", () => {
    const c = canvas();
    const f = canvasFocus(c.doc, [c.E])!;
    expect(f.frames[0]).toMatchObject({ name: "Shot 1", makeType: "storyboard", layerCount: 0, layers: [], shot: { caption: "She opens the door", type: "close" } });
    // Longer than the digest keeps (set raw: the schema caps captions too).
    (c.doc.getMap("artboards").get(c.E) as { set(k: string, v: unknown): void }).set("shotCaption", "y".repeat(300));
    expect(canvasFocus(c.doc, [c.E])!.frames[0]!.shot!.caption).toHaveLength(201);
  });

  it("caps the layers listed per frame but keeps every layer id", () => {
    const c = canvas();
    for (let i = 0; i < 30; i++) addText(c.doc, { frameId: c.F, width: 100, height: 40, text: `t${i}` }, U);
    const f = canvasFocus(c.doc, [c.F])!;
    expect([f.frames[0]!.layers.length, f.frames[0]!.layerCount, f.layerIds.length]).toEqual([DIGEST_MAX_LAYERS, 32, 32]);
    expect(f.frames[0]!.layersOmitted).toBe(32 - DIGEST_MAX_LAYERS);
  });

  it("grants: a locked, hidden, page-view or built-site frame is not layersEditable; a locked layer says so", () => {
    const c = canvas();
    setLocked(c.doc, [c.f2], true, U);
    expect(canvasFocus(c.doc, [c.F])!.frames[0]!.layers[1]).toEqual({ id: c.f2, type: "text", locked: true, text: "Sub" });
    setLocked(c.doc, [c.F], true, U);
    expect(canvasFocus(c.doc, [c.F])!.frames[0]).toMatchObject({ locked: true, layersEditable: false });
    const H = createFrame(c.doc, { makeType: "ad", presetId: "ad-square", name: "Hidden", x: 0, y: 9000 }, U);
    setVisible(c.doc, [H], false, U);
    const built = createFrame(c.doc, { makeType: "site", presetId: "site-desktop", name: "Built", x: 0, y: -5000, makeId: "m_" + "f".repeat(32) }, U);
    const view = createFrame(c.doc, { makeType: "site", presetId: "site-desktop", name: "About", x: 0, y: -9000 }, U);
    (c.doc.getMap("artboards").get(view) as { set(k: string, v: unknown): void }).set("sitePage", "about");
    const f = canvasFocus(c.doc, [H, built, view, c.E])!;
    expect(f.frames.map((x) => [x.id, x.layersEditable])).toEqual([[H, false], [built, false], [view, false], [c.E, true]]);
    expect(f.grantFrameIds).toEqual([c.E]);
  });

  it("a site frame's make id stays out of the digest, even a forged one (fix batch 1, WARN 6)", () => {
    const doc = createCanvasDoc();
    const S = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: "m_" + "e".repeat(32) }, U);
    const A = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", name: "Screen", x: 4000, y: 0, makeId: "m_" + "d".repeat(32) }, U);
    const f = canvasFocus(doc, [S, A])!;
    expect(f.frames.map((x) => x.makeId)).toEqual([null, "m_" + "d".repeat(32)]);
  });

  it("eight text-heavy frames with high-escape text fit one budget, counted as sent, with omitted markers (WARN 5)", () => {
    const doc = createCanvasDoc();
    const text = '<"\\>'.repeat(40);
    const ids = Array.from({ length: 10 }, (_, i) => {
      const id = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: `<${"n".repeat(70)}${i}`, x: i * 3000, y: 0 }, U);
      for (let k = 0; k < 30; k++) addText(doc, { frameId: id, width: 300, height: 60, text }, U);
      return id;
    });
    const f = canvasFocus(doc, ids)!;
    const sent = JSON.stringify(f.frames).replace(/</g, "\\u003c").length;
    expect(sent).toBeLessThanOrEqual(DIGEST_MAX_FRAME_CHARS);
    expect(f.frames.length).toBeGreaterThan(0);
    expect(f.frames.length).toBeLessThan(8);
    for (const fr of f.frames) expect(fr.layers.length + (fr.layersOmitted ?? 0)).toBe(30);
    expect(f.layerIds).toHaveLength(300);
    expect(f.scope.frameCount).toBe(10);
  });

  it("a child names its frame as context; stale ids alone give null", () => {
    const c = canvas();
    expect(canvasFocus(c.doc, [c.f1])!.scope).toMatchObject({ via: "child", others: 0, inside: 1, frames: [{ id: c.F }] });
    expect(canvasFocus(c.doc, [c.f1])!.grantFrameIds).toEqual([]);
    expect(canvasFocus(c.doc, ["gone"])).toBeNull();
    expect(canvasFocus(c.doc, [])).toBeNull();
  });
});

describe("focusNote", () => {
  const one = { frames: [{ id: "F", name: "Spring ad", makeType: "ad", layers: 2 }], frameCount: 1, via: "selected" as const, others: 0 };
  const o = { items: 0, canvasItems: 0, editable: 1, viewFrame: true };

  it("a selected frame: about it and its layers, which layers are in the edit scope, never 'Nothing is selected'", () => {
    const n = focusNote(one, o);
    expect(n).toBe(
      "the user selected the frame in `frames`: this message is about it and its layers. Unlocked layers of a frame with layersEditable are in the edit scope of move_nodes, resize_node and set_style. get_selection lists the layers; view_frame shows a frame. The frame holds no library items; get_canvas lists the rest of the canvas.",
    );
    // The untrusted name stays in the data, out of the prose; no promise about deletes, links or locks.
    expect(n).not.toContain("Spring ad");
    expect(n).not.toMatch(/You may|link|delet/);
  });

  it("no frame with layersEditable (locked, page view, built site, Google mode): no edit sentence (WARN 3)", () => {
    expect(focusNote(one, { ...o, editable: 0 })).not.toContain("edit scope");
  });

  it("view_frame is named only when this run has it (WARN 3)", () => {
    expect(focusNote(one, { ...o, viewFrame: false })).not.toContain("view_frame");
    expect(focusNote({ ...one, via: "child", others: 0, inside: 1 }, { ...o, viewFrame: false })).not.toContain("view_frame");
  });

  it("frames left out are counted, never claimed listed (WARN 5)", () => {
    expect(focusNote({ ...one, frameCount: 10 }, { ...o, listed: 3 })).toContain("`frames` lists 3 of 10; get_selection lists every one.");
    expect(focusNote({ ...one, frameCount: 3 }, o)).not.toContain("lists 3 of");
  });

  it("several frames, a frame plus cards, a child with a card, a panel, no frame", () => {
    expect(focusNote({ ...one, frameCount: 3 }, { ...o, items: 2 })).toMatch(/^the user selected 3 frames in `frames`: this message is about them and their layers\..*The items in `items` are the references\.$/);
    expect(focusNote({ ...one, others: 2 }, o)).toContain("2 other selected nodes are in focus too.");
    // The context frame is named by id; a card beside the layer is not "inside" (WARN 4); the own-node rule is not restated.
    expect(focusNote({ ...one, via: "child", others: 1, inside: 1 }, o)).toBe(
      'the user selected 1 layer of frame F and 1 other node: that frame is the context for this message. Its other layers are not selected. view_frame with frameIds ["F"] shows it. The frame holds no library items; get_canvas lists the rest of the canvas.',
    );
    expect(focusNote({ ...one, via: "panel", others: 1 }, { ...o, viewFrame: false })).toBe(
      "the user selected a panel pinned to frame F: that frame is the context for this message. Its other layers are not selected. The frame holds no library items; get_canvas lists the rest of the canvas.",
    );
    // An id that is not plain is not put in the prose.
    expect(focusNote({ ...one, frames: [{ ...one.frames[0]!, id: "a b" }], via: "child", others: 0, inside: 1 }, o)).toContain("1 layer of the frame in `frames`:");
    const none = focusNote({ frames: [], frameCount: 0, via: null, others: 2 }, { ...o, canvasItems: 5 });
    expect(none).toBe("the user selected 2 nodes. The selection holds no library items, so every item on this canvas is a reference. get_canvas has positions; view_items shows the images.");
    // The runner's non-vision rewrite still finds its phrase.
    expect(none.replace("; view_items shows the images.", ".")).toMatch(/get_canvas has positions\.$/);
  });
});

describe("buildInspiration with a frame in focus (stub reader)", () => {
  const scope = fixtureScope();
  const stub = (doc: ReturnType<typeof createCanvasDoc>) => async (_id: string, ids: readonly string[] = []) => ({ entries: [], focus: canvasFocus(doc, ids) });

  it("an empty frame still gets a digest and a chip scope", async () => {
    const c = canvas();
    const r = await buildInspiration(scope, req([c.E]), { agentOrigin: "agent:chat.x", readCanvas: stub(c.doc), frameEdits: true });
    expect(r.chip).toEqual({ source: "none", count: 0, total: 0, scope: { frames: [{ id: c.E, name: "Shot 1", makeType: "storyboard", layers: 0 }], frameCount: 1, via: "selected", others: 0 } });
    expect(r.digest).toMatchObject({ source: "selection", total: 0, shown: 0, items: [], frames: [{ id: c.E, layerCount: 0, layersEditable: true }] });
    expect(r.digest!.note).toContain("this message is about it and its layers");
    expect(r.grantFrameIds).toEqual([c.E]);
  });

  it("Google mode: no grants, no make ids, no edit sentence (WARN 3, WARN 6)", async () => {
    const doc = createCanvasDoc();
    const A = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", name: "Screen", x: 0, y: 0, makeId: "m_" + "d".repeat(32) }, U);
    addText(doc, { frameId: A, width: 300, height: 60, text: "Hi" }, U);
    const r = await buildInspiration(scope, req([A]), { agentOrigin: "agent:chat.x", readCanvas: stub(doc), frameEdits: false });
    expect(r.grantFrameIds).toEqual([]);
    expect(r.digest!.frames![0]).toMatchObject({ makeId: null, layersEditable: false });
    expect(r.digest!.note).not.toContain("edit scope");
    expect(r.digest!.note).not.toContain("view_frame");
  });

  it("a failed read grants nothing (BLOCK 1)", async () => {
    const c = canvas();
    const r = await buildInspiration(scope, req([c.F]), { agentOrigin: "agent:chat.x", readCanvas: async () => { throw new Error("sync down"); }, frameEdits: true });
    expect(r.grantFrameIds).toEqual([]);
  });

  it("more frames than fit: framesOmitted and a note that says so (WARN 5)", async () => {
    const doc = createCanvasDoc();
    const ids = Array.from({ length: 10 }, (_, i) => createFrame(doc, { makeType: "ad", presetId: "ad-square", name: `F${i}`, x: i * 3000, y: 0 }, U));
    const r = await buildInspiration(scope, req(ids), { agentOrigin: "agent:chat.x", readCanvas: stub(doc), frameEdits: true });
    expect([r.digest!.frames!.length, r.digest!.framesOmitted]).toEqual([8, 2]);
    expect(r.digest!.note).toContain("`frames` lists 8 of 10");
  });

  it("nothing selected and an old-style reader: today's result, no scope", async () => {
    const r = await buildInspiration(scope, req([]), { agentOrigin: "agent:chat.x", readCanvas: async () => [] });
    expect(r.chip).toEqual({ source: "none", count: 0, total: 0 });
    expect(r.digest).toBeNull();
  });

  it("the reader gets the selection", async () => {
    const c = canvas();
    const seen: (readonly string[] | undefined)[] = [];
    await buildInspiration(scope, req([c.F, "gone"]), { agentOrigin: "agent:chat.x", readCanvas: async (_c, ids) => (seen.push(ids), []) });
    expect(seen[0]).toEqual([c.F, "gone"]);
  });
});

describe("through the chat route (real sync server, fake CLI)", () => {
  let sync: Awaited<ReturnType<typeof startSyncServer>>;
  const ids = { F: "", E: "", L: "", H: "" };
  const CANVAS = "frame-focus";

  beforeAll(async () => {
    sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
    process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
    await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
      ids.F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Spring ad", x: 0, y: 0 }, U);
      ids.L = addText(doc, { frameId: ids.F, width: 300, height: 60, text: "Headline" }, U);
      addText(doc, { frameId: ids.F, width: 300, height: 60, text: "Sub" }, U);
      ids.E = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Blank", x: 3000, y: 0 }, U);
      ids.H = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Hidden", x: 6000, y: 0 }, U);
      setVisible(doc, [ids.H], false, U);
      pinLivePanel(doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [ids.F], x: 0, y: -3000, name: "Tide" }, U);
    });
  }, 35000);

  afterAll(async () => {
    await settleJobs();
    await sync.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const lastRun = () => readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { stdin: string; argv: string[] }).at(-1)!;
  const lastStdin = () => lastRun().stdin;
  /** The MCP server's settings for the last run (the env the stash MCP server starts with). */
  const lastMcpEnv = () => {
    const argv = lastRun().argv;
    return JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!).mcpServers.stash.env as Record<string, string>;
  };
  const block = (stdin: string) => JSON.parse(stdin.slice(stdin.indexOf("<untrusted_context>") + 19, stdin.indexOf("</untrusted_context>")).trim());
  const send = (selectedNodeIds: string[]) => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    return chat.POST(post("/api/agent/chat", { message: "Make it warmer.", scope: { type: "canvas", canvasId: CANVAS }, context: { surface: "canvas", selectedNodeIds, itemIds: [] } }));
  };

  it("a selected frame: the start event names it and the digest lists its layers", async () => {
    const events = await ndjson(await send([ids.F])).rest();
    const start = events[0] as Extract<ChatEvent, { type: "start" }>;
    expect(start.inspiration).toEqual({ source: "none", count: 0, total: 0, scope: { frames: [{ id: ids.F, name: "Spring ad", makeType: "ad", layers: 2 }], frameCount: 1, via: "selected", others: 0 } });
    const data = block(lastStdin());
    expect(data.inspiration.frames[0]).toMatchObject({ id: ids.F, name: "Spring ad", layerCount: 2, layers: [{ type: "text", text: "Headline" }, { type: "text", text: "Sub" }] });
    expect(data.inspiration.note).toContain("this message is about it and its layers");
    expect(data.inspiration.note).not.toContain("Nothing is selected");
  });

  it("the grant list reaches the MCP server: a selected frame only; a child, a hidden frame or a stale id grant nothing (BLOCK 1)", async () => {
    await ndjson(await send([ids.F])).rest();
    expect(JSON.parse(lastMcpEnv().STASH_AGENT_FRAME_GRANTS!)).toEqual([ids.F]);
    await ndjson(await send([ids.L])).rest();
    expect(lastMcpEnv().STASH_AGENT_FRAME_GRANTS).toBeUndefined();
    await ndjson(await send([ids.H])).rest();
    expect(lastMcpEnv().STASH_AGENT_FRAME_GRANTS).toBeUndefined();
    await ndjson(await send(["gone-1", ids.H])).rest();
    expect(lastMcpEnv().STASH_AGENT_FRAME_GRANTS).toBeUndefined();
  });

  it("an empty frame and stale ids", async () => {
    const empty = (await ndjson(await send([ids.E])).rest())[0] as Extract<ChatEvent, { type: "start" }>;
    expect(empty.inspiration?.scope).toMatchObject({ frames: [{ name: "Blank", layers: 0 }], via: "selected" });
    const stale = (await ndjson(await send(["gone-1"])).rest())[0] as Extract<ChatEvent, { type: "start" }>;
    expect(stale.inspiration).toEqual({ source: "none", count: 0, total: 0 });
  });
});
