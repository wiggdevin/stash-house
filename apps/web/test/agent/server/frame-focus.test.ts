// @vitest-environment node
import type { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatEvent, ChatRequest } from "@stash/schema";
import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
import { FAKE, mcpEnvOf, ndjson, parseBlock, post, readRuns, tempStore } from "./helpers";

const dir = tempStore("frame-focus");
const { addShape, addText, createCanvasDoc, createFrame, LOCAL, pinLivePanel, setLocked, setShot, setVisible } = await import("@stash/doc");
const { buildInspiration, canvasFocus, focusNote, DIGEST_MAX_FRAME_CHARS, DIGEST_MAX_LAYERS } = await import("@/agent-server/inspiration");
const { MakeStore, createRenderJob, failRenderJob, finishRenderJob, getIdentityStore, getRenderJob, getStore, setRenderProgress } = await import("@stash/data");
const chat = await import("@/app/api/agent/chat/route");
const { agentStore, settleJobs } = await import("@/agent-server/state");
const peer = await import("@/agent-server/canvas-peer");

const U = "local-user" as const;
const req = (selectedNodeIds: string[]): ChatRequest => ({ scope: { type: "canvas", canvasId: "c" }, message: "make it warmer", context: { surface: "canvas", selectedNodeIds, itemIds: [] } }) as ChatRequest;
function canvas() {
  const doc = createCanvasDoc(), F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Spring ad", x: 0, y: 0 }, U);
  const f1 = addText(doc, { frameId: F, width: 300, height: 60, text: "Headline" }, U), f2 = addText(doc, { frameId: F, width: 300, height: 60, text: "Sub" }, U);
  const E = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", name: "Shot 1", x: 3000, y: 0 }, U);
  setShot(doc, E, { shotCaption: "She opens the door", shotType: "close" }, U);
  return { doc, F, f1, f2, E };
}

describe("canvasFocus, focusNote & buildInspiration", () => {
  it("extracts frame scope/layers/grants, caps layers & high-escape budget, strips site makeId, and handles child/empty/stale", () => {
    const c = canvas(), f = canvasFocus(c.doc, [c.F])!;
    expect(f.scope).toEqual({ frames: [{ id: c.F, name: "Spring ad", makeType: "ad", layers: 2 }], frameCount: 1, via: "selected", others: 0 });
    expect(f.frames).toEqual([{ id: c.F, name: "Spring ad", makeType: "ad", makeId: null, locked: false, layersEditable: true, layerCount: 2, layers: [{ id: c.f1, type: "text", text: "Headline" }, { id: c.f2, type: "text", text: "Sub" }] }]);
    expect([f.layerIds, f.grantFrameIds]).toEqual([[c.f1, c.f2], [c.F]]);

    expect(canvasFocus(c.doc, [c.E])!.frames[0]).toMatchObject({ name: "Shot 1", makeType: "storyboard", layerCount: 0, layers: [], shot: { caption: "She opens the door", type: "close" } });
    (c.doc.getMap("artboards").get(c.E) as { set(k: string, v: unknown): void }).set("shotCaption", "y".repeat(300));
    expect(canvasFocus(c.doc, [c.E])!.frames[0]!.shot!.caption).toHaveLength(201);

    for (let i = 0; i < 30; i++) addText(c.doc, { frameId: c.F, width: 100, height: 40, text: `t${i}` }, U);
    const capped = canvasFocus(c.doc, [c.F])!;
    expect([capped.frames[0]!.layers.length, capped.frames[0]!.layerCount, capped.layerIds.length, capped.frames[0]!.layersOmitted]).toEqual([DIGEST_MAX_LAYERS, 32, 32, 32 - DIGEST_MAX_LAYERS]);

    setLocked(c.doc, [c.f2], true, U); expect(canvasFocus(c.doc, [c.F])!.frames[0]!.layers[1]).toEqual({ id: c.f2, type: "text", locked: true, text: "Sub" });
    setLocked(c.doc, [c.F], true, U); expect(canvasFocus(c.doc, [c.F])!.frames[0]).toMatchObject({ locked: true, layersEditable: false });
    const H = createFrame(c.doc, { makeType: "ad", presetId: "ad-square", name: "Hidden", x: 0, y: 9000 }, U); setVisible(c.doc, [H], false, U);
    const built = createFrame(c.doc, { makeType: "site", presetId: "site-desktop", name: "Built", x: 0, y: -5000, makeId: "m_" + "f".repeat(32) }, U);
    const view = createFrame(c.doc, { makeType: "site", presetId: "site-desktop", name: "About", x: 0, y: -9000 }, U);
    (c.doc.getMap("artboards").get(view) as { set(k: string, v: unknown): void }).set("sitePage", "about");
    const g = canvasFocus(c.doc, [H, built, view, c.E])!;
    expect([g.frames.map((x) => [x.id, x.layersEditable]), g.grantFrameIds, canvasFocus(c.doc, [c.f1])!.grantFrameIds, canvasFocus(c.doc, ["gone"]), canvasFocus(c.doc, [])]).toEqual([[[H, false], [built, false], [view, false], [c.E, true]], [c.E], [], null, null]);
    expect(canvasFocus(c.doc, [c.f1])!.scope).toMatchObject({ via: "child", others: 0, inside: 1, frames: [{ id: c.F }] });

    const doc2 = createCanvasDoc(), S = createFrame(doc2, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: "m_" + "e".repeat(32) }, U), A = createFrame(doc2, { makeType: "app-screen", presetId: "app-iphone", name: "Screen", x: 4000, y: 0, makeId: "m_" + "d".repeat(32) }, U);
    expect(canvasFocus(doc2, [S, A])!.frames.map((x) => x.makeId)).toEqual([null, "m_" + "d".repeat(32)]);

    const doc3 = createCanvasDoc(), ids = Array.from({ length: 10 }, (_, i) => {
      const id = createFrame(doc3, { makeType: "ad", presetId: "ad-square", name: `<${"n".repeat(70)}${i}`, x: i * 3000, y: 0 }, U);
      for (let k = 0; k < 30; k++) addText(doc3, { frameId: id, width: 300, height: 60, text: '<"\\>'.repeat(40) }, U);
      return id;
    });
    const big = canvasFocus(doc3, ids)!;
    expect(JSON.stringify(big.frames).replace(/</g, "\\u003c").length).toBeLessThanOrEqual(DIGEST_MAX_FRAME_CHARS);
    expect(big.frames.length).toBeGreaterThan(0); expect(big.frames.length).toBeLessThan(8);
    for (const fr of big.frames) expect(fr.layers.length + (fr.layersOmitted ?? 0)).toBe(30);
    expect([big.layerIds.length, big.scope.frameCount]).toEqual([300, 10]);
  });

  it("formats focusNote and wires focus into buildInspiration", async () => {
    const one = { frames: [{ id: "F", name: "Spring ad", makeType: "ad", layers: 2 }], frameCount: 1, via: "selected" as const, others: 0 };
    const o = { items: 0, canvasItems: 0, editable: 1, viewFrame: true }, n = focusNote(one, o);
    expect(n).toBe("the user selected the frame in `frames`: this message is about it and its layers. Unlocked layers of a frame with layersEditable are in the edit scope of move_nodes, resize_node and set_style. get_selection lists the layers; view_frame shows a frame. The frame holds no library items; get_canvas lists the rest of the canvas.");
    expect(n).not.toMatch(/Spring ad|You may|link|delet/);
    expect(focusNote(one, { ...o, editable: 0 })).not.toContain("edit scope");
    expect(focusNote(one, { ...o, viewFrame: false })).not.toContain("view_frame");
    expect(focusNote({ ...one, via: "child", others: 0, inside: 1 }, { ...o, viewFrame: false })).not.toContain("view_frame");
    expect(focusNote({ ...one, frameCount: 10 }, { ...o, listed: 3 })).toContain("`frames` lists 3 of 10; get_selection lists every one.");
    expect(focusNote({ ...one, frameCount: 3 }, o)).not.toContain("lists 3 of");
    expect(focusNote({ ...one, frameCount: 3 }, { ...o, items: 2 })).toMatch(/^the user selected 3 frames in `frames`: this message is about them and their layers\..*The items in `items` are the references\.$/);
    expect(focusNote({ ...one, others: 2 }, o)).toContain("2 other selected nodes are in focus too.");
    expect(focusNote({ ...one, via: "child", others: 1, inside: 1 }, o)).toBe('the user selected 1 layer of frame F and 1 other node: that frame is the context for this message. Its other layers are not selected. view_frame with frameIds ["F"] shows it. The frame holds no library items; get_canvas lists the rest of the canvas.');
    expect(focusNote({ ...one, via: "panel", others: 1 }, { ...o, viewFrame: false })).toBe("the user selected a panel pinned to frame F: that frame is the context for this message. Its other layers are not selected. The frame holds no library items; get_canvas lists the rest of the canvas.");
    expect(focusNote({ ...one, frames: [{ ...one.frames[0]!, id: "a b" }], via: "child", others: 0, inside: 1 }, o)).toContain("1 layer of the frame in `frames`:");
    const none = focusNote({ frames: [], frameCount: 0, via: null, others: 2 }, { ...o, canvasItems: 5 });
    expect(none).toBe("the user selected 2 nodes. The selection holds no library items, so every item on this canvas is a reference. get_canvas has positions; view_items shows the images.");

    const scope = fixtureScope(), stub = (doc: ReturnType<typeof createCanvasDoc>) => async (_id: string, ids: readonly string[] = []) => ({ entries: [], focus: canvasFocus(doc, ids) });
    const c = canvas(), r = await buildInspiration(scope, req([c.E]), { agentOrigin: "agent:chat.x", readCanvas: stub(c.doc), frameEdits: true });
    expect(r.chip).toEqual({ source: "none", count: 0, total: 0, scope: { frames: [{ id: c.E, name: "Shot 1", makeType: "storyboard", layers: 0 }], frameCount: 1, via: "selected", others: 0 } });
    expect(r.digest).toMatchObject({ source: "selection", total: 0, shown: 0, items: [], frames: [{ id: c.E, layerCount: 0, layersEditable: true }] });
    expect(r.grantFrameIds).toEqual([c.E]);

    const docG = createCanvasDoc(), A = createFrame(docG, { makeType: "app-screen", presetId: "app-iphone", name: "Screen", x: 0, y: 0, makeId: "m_" + "d".repeat(32) }, U);
    addText(docG, { frameId: A, width: 300, height: 60, text: "Hi" }, U);
    const rg = await buildInspiration(scope, req([A]), { agentOrigin: "agent:chat.x", readCanvas: stub(docG), frameEdits: false });
    expect([rg.grantFrameIds, rg.digest!.frames![0]]).toEqual([[], expect.objectContaining({ makeId: null, layersEditable: false })]);
    expect(rg.digest!.note).not.toMatch(/edit scope|view_frame/);
    expect((await buildInspiration(scope, req([c.F]), { agentOrigin: "agent:chat.x", readCanvas: async () => { throw new Error("down"); }, frameEdits: true })).grantFrameIds).toEqual([]);

    const doc10 = createCanvasDoc(), ids10 = Array.from({ length: 10 }, (_, i) => createFrame(doc10, { makeType: "ad", presetId: "ad-square", name: `F${i}`, x: i * 3000, y: 0 }, U));
    const r10 = await buildInspiration(scope, req(ids10), { agentOrigin: "agent:chat.x", readCanvas: stub(doc10), frameEdits: true });
    expect([r10.digest!.frames!.length, r10.digest!.framesOmitted]).toEqual([8, 2]);
    expect(r10.digest!.note).toContain("`frames` lists 8 of 10");
    expect(await buildInspiration(scope, req([]), { agentOrigin: "agent:chat.x", readCanvas: async () => [] })).toMatchObject({ chip: { source: "none", count: 0, total: 0 }, digest: null });
    const seen: (readonly string[] | undefined)[] = [];
    await buildInspiration(scope, req([c.F, "gone"]), { agentOrigin: "agent:chat.x", readCanvas: async (_c, ids) => (seen.push(ids), []) });
    expect(seen[0]).toEqual([c.F, "gone"]);
  });
});

describe("chat route frame focus, point/box mark & startup render recovery", () => {
  let sync: Awaited<ReturnType<typeof startTestSync>>;
  const ids = { F: "", E: "", L: "", H: "" }, CANVAS = "frame-focus";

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
  }, 35_000);
  afterAll(async () => { await settleJobs(); await sync.stop(); rmSync(dir, { recursive: true, force: true }); });

  const lastMcpEnv = () => mcpEnvOf(readRuns(dir).at(-1)!.argv);
  const send = (selectedNodeIds: string[]) => { process.env.STASH_CLAUDE_BIN = FAKE("ok"); return chat.POST(post("/api/agent/chat", { message: "Make it warmer.", scope: { type: "canvas", canvasId: CANVAS }, context: { surface: "canvas", selectedNodeIds, itemIds: [] } })); };

  it("propagates selected frame focus and grants to start event, digest, and MCP env", async () => {
    const start = (await ndjson(await send([ids.F])).rest())[0] as Extract<ChatEvent, { type: "start" }>;
    expect(start.inspiration).toEqual({ source: "none", count: 0, total: 0, scope: { frames: [{ id: ids.F, name: "Spring ad", makeType: "ad", layers: 2 }], frameCount: 1, via: "selected", others: 0 } });
    const data = parseBlock(readRuns(dir).at(-1)!.stdin);
    expect(data.inspiration.frames[0]).toMatchObject({ id: ids.F, name: "Spring ad", layerCount: 2, layers: [{ type: "text", text: "Headline" }, { type: "text", text: "Sub" }] });
    expect([data.inspiration.note, JSON.parse(lastMcpEnv().STASH_AGENT_FRAME_GRANTS!)]).toEqual([expect.stringContaining("this message is about it and its layers"), [ids.F]]);
    for (const sel of [[ids.L], [ids.H], ["gone-1", ids.H]]) { await ndjson(await send(sel)).rest(); expect(lastMcpEnv().STASH_AGENT_FRAME_GRANTS).toBeUndefined(); }
    expect(((await ndjson(await send([ids.E])).rest())[0] as Extract<ChatEvent, { type: "start" }>).inspiration?.scope).toMatchObject({ frames: [{ name: "Blank", layers: 0 }], via: "selected" });
    expect(((await ndjson(await send(["gone-1"])).rest())[0] as Extract<ChatEvent, { type: "start" }>).inspiration).toEqual({ source: "none", count: 0, total: 0 });
  });

  it("validates point & box marks and delivers valid marks as untrusted hint only", async () => {
    const scope = fixtureScope("point"), doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: -35, y: 14 }, LOCAL);
    const layerId = addShape(doc, { frameId, shape: "ellipse", x: 620, y: 296, width: 44, height: 44 }, LOCAL);
    const mark = { frameId, width: 1080, height: 1080, x: 642, y: 318, layerId };
    const box = { kind: "box", frameId, width: 1080, height: 1080, x: 600, y: 300, w: 85, h: 36, layerIds: [layerId] };
    const spy = vi.spyOn(peer, "withCanvasPeer").mockImplementation(async (_, read) => read(doc));
    const sendMark = (point: typeof mark | typeof box, selectedNodeIds = [point.frameId]) => { process.env.STASH_CLAUDE_BIN = FAKE("ok"); return chat.POST(post("/api/agent/chat", { scope: { type: "canvas", canvasId: "point" }, context: { surface: "canvas", selectedNodeIds }, message: "Place an X here", mark: point })); };
    try {
      for (const patch of [{ frameId: "elsewhere" }, { x: 1080 }, { y: 1080 }, { height: 1000 }, { layerId: "gone" }]) { const res = await sendMark({ ...mark, ...patch }); expect([res.status, (await res.json()).message]).toEqual([400, expect.stringMatching(/point|frame/i)]); }
      expect((await sendMark(mark, [])).status).toBe(400);
      for (const patch of [{ frameId: "elsewhere" }, { x: 1000 }, { y: 1050 }, { w: 0 }, { h: 0 }, { height: 1024 }, { layerIds: [] }]) { const res = await sendMark({ ...box, ...patch }); expect([res.status, (await res.json()).message]).toEqual([400, expect.stringMatching(/box|frame/i)]); }
      for (const hint of [mark, box]) {
        const res = await sendMark(hint); expect(res.status).toBe(200); await ndjson(res).rest();
        const block = parseBlock(readRuns(dir).at(-1)!.stdin), env = lastMcpEnv();
        expect(block.mark).toMatchObject(hint);
        expect(block.mark.coordinates).toContain(`frame-local pixels from the top-left of frame ${frameId}, size 1080 x 1080`);
        expect(block.mark.placement).toContain("kind" in hint ? "centre (642.5, 318)" : "x - w/2, y - h/2");
        expect(block.mark.scope).toMatch(/hint.*no selection or write permission/i);
        expect(block.context).not.toHaveProperty("mark");
        expect([JSON.parse(env.STASH_AGENT_CONTEXT!), JSON.parse(env.STASH_AGENT_FRAME_GRANTS!)]).toEqual([block.context, [frameId]]);
        const msgs = agentStore(scope).listMessages(res.headers.get("x-stash-conversation-id")!);
        expect(msgs[0]?.context).toEqual(block.context); expect(JSON.stringify(msgs)).not.toContain('"mark"');
      }
    } finally { spy.mockRestore(); doc.destroy(); }
  });

  it("open-mode startup fails abandoned queued/running renders while leaving finished renders and generation jobs untouched", async () => {
    expect(process.env.STASH_AUTH_MODE).toBe("open");
    const scope = fixtureScope("startup-renders"), store = getStore(scope), make = new MakeStore(store).ensure({ canvasId: "startup-renders", frameId: "frame", makeType: "clip", title: "Startup" });
    const queued = createRenderJob(store, make.id), running = createRenderJob(store, make.id); setRenderProgress(store, running.id, 0.4);
    const done = finishRenderJob(store, createRenderJob(store, make.id).id)!, failed = failRenderJob(store, createRenderJob(store, make.id).id, "ffmpeg exited 1")!;
    const db = getIdentityStore().db, at = new Date(0).toISOString();
    db.prepare("INSERT INTO generation_jobs (workspace_id,requester_id,id,status,item_id,canvas_id,json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run(scope.workspaceId, scope.userId, "g_done", "success", "item-1", null, '{"kept":true}', at, at);
    const genBefore = db.prepare("SELECT * FROM generation_jobs ORDER BY rowid").all();

    vi.stubEnv("NEXT_RUNTIME", "nodejs"); vi.stubEnv("NEXT_PHASE", undefined);
    const key = Symbol.for("stash.agent.startup"), g = globalThis as Record<symbol, unknown>, evs = ["exit", "SIGTERM", "SIGINT"] as const, em = process as unknown as EventEmitter, before = evs.map((e) => new Set(em.listeners(e)));
    delete g[key];
    try { await (await import("@/instrumentation")).register(); } finally {
      for (const [i, e] of evs.entries()) for (const fn of em.listeners(e)) if (!before[i]!.has(fn)) em.removeListener(e, fn as () => void);
      delete g[key]; vi.unstubAllEnvs();
    }
    expect([getRenderJob(store, queued.id), getRenderJob(store, running.id), getRenderJob(store, done.id), getRenderJob(store, failed.id)]).toEqual([expect.objectContaining({ status: "failed", error: "the server restarted during the render" }), expect.objectContaining({ status: "failed", error: "the server restarted during the render" }), done, failed]);
    expect([db.prepare("SELECT count(*) n FROM render_jobs WHERE status IN ('queued','running')").get()?.n, db.prepare("SELECT * FROM generation_jobs ORDER BY rowid").all()]).toEqual([0, genBefore]);
  });
});
