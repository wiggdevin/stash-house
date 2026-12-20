import { addText, createCanvasDoc, createFrame, docInternals, frameChildren, getFrame, joinMake, listFrames, LOCAL, makeFrames, placeItem, resizeFrame, setFrameMake, setLocked, setParent, setShot } from "@stash/doc";
import { AGENT_TOOLS_PENDING, STORYBOARD_FILL, STORYBOARD_MAKER_TOOL_INPUTS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { descriptions } from "../src/maker/storyboard";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { MAKE_D as NEW, makeTestCtx, parseUntrusted as parse, withMcpClient, type RouteFn } from "./helpers";

const OLD = "m_" + "a".repeat(32), OTHER = "m_" + "b".repeat(32), AGENT = "agent:chat" as const;
const makeRow = (id: string, frameId: string, over: Record<string, unknown> = {}) => ({
  id, canvasId: "main", frameId, makeType: "storyboard", title: "Board", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t", ...over,
});
const imageItem = { id: "lib-1", kind: "image", title: "x", cover: { media: { root: "library", path: "media/a.jpg" }, width: 800, height: 600 }, payload: { media: { root: "library", path: "media/a.jpg" } } };
const okRoutes: Record<string, RouteFn> = { "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": (c) => [201, { make: makeRow(NEW, c.body.frameId) }] };
const sbInput = (shots: unknown[], extra: Record<string, unknown> = {}, presetId = "sb-wide") => STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId, shots, ...extra });
const shotsN = (n: number, extra: Record<string, unknown> = {}, presetId = "sb-wide") => sbInput(Array.from({ length: n }, (_, i) => ({ caption: `Shot caption ${i + 1}` })), extra, presetId);
const handFrame = (doc: Y.Doc, presetId = "sb-wide", at = { x: 5000, y: 3000 }) => createFrame(doc, { makeType: "storyboard", presetId, x: at.x, y: at.y, name: "Storyboard · Wide", background: "#151515" }, LOCAL);
const badAt = (n: number, at: number, firstText?: string) => {
  const shots: { caption: string; durationS: number; text?: string }[] = Array.from({ length: n }, (_, i) => ({ caption: `Shot caption ${i + 1}`, durationS: 2 }));
  shots[at]!.durationS = 99;
  if (firstText) shots[0]!.text = firstText;
  return { title: "Board", presetId: "sb-wide", shots } as never;
};

describe("make_storyboard core and MCP wiring", () => {
  it("is active, listed over MCP, lays out shots with covers/text/fill, respects bounds and scope", async () => {
    expect(AGENT_TOOLS_PENDING).not.toContain("make_storyboard");
    expect(STORYBOARD_FILL).toBe("#151515");
    expect(descriptions.make_storyboard).toMatch(/selected.*frameId|frameId.*selected/s);
    expect(descriptions.make_storyboard.length).toBeLessThanOrEqual(4000);

    const mcp = makeTestCtx({ routes: okRoutes });
    await withMcpClient(mcp.ctx, async (client) => {
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("make_storyboard");
      const res = (await client.callTool({ name: "make_storyboard", arguments: { title: "Board", presetId: "sb-wide", shots: [{ caption: "One" }, { caption: "Two", itemId: "lib-1" }] } })) as any;
      expect(res.isError).toBeFalsy();
      const out = parse(res.content[0].text);
      expect(makeFrames(mcp.ctx.canvas!, NEW).map((f) => f.id)).toEqual(out.frameIds);
      expect(frameChildren(mcp.ctx.canvas!, out.frameIds[1]).map((k: any) => k.name)).toEqual(["sb.still"]);
    });

    const { ctx, calls } = makeTestCtx({ routes: okRoutes });
    const out = parse(await H.make_storyboard(ctx, sbInput([{ caption: "Open on the street", shotType: "wide", durationS: 3, itemId: "lib-1" }, { caption: "Her face", shotType: "close", shotCamera: "push-in", text: "INT. NIGHT" }, { caption: "Door" }])));
    expect(out).toMatchObject({ makeId: NEW, totalS: 7 });
    const frames = makeFrames(ctx.canvas!, NEW);
    expect(frames.map((f) => f.page)).toEqual([0, 1, 2]);
    expect(frames.map((f) => f.background)).toEqual(["#151515", "#151515", "#151515"]);
    expect(frames[1]).toMatchObject({ makeType: "storyboard", presetId: "sb-wide", shotCaption: "Her face", shotType: "close", shotCamera: "push-in", shotDurationS: 2 });
    expect(frames[1]!.left - frames[0]!.left).toBe(2000);
    expect(new Set(frames.map((f) => f.top)).size).toBe(1);
    expect(frameChildren(ctx.canvas!, frames[0]!.id).map((k: any) => k.type)).toEqual(["layer"]);
    expect(frameChildren(ctx.canvas!, frames[1]!.id).map((k: any) => k.type)).toEqual(["text"]);
    expect(ctx.budget.maker?.nodes).toBe(5);
    expect(calls.find((c) => c.method === "GET")!.path).toBe("/items/lib-1?use=make");

    const fDoc = createCanvasDoc(), fc = makeTestCtx({ canvas: fDoc, routes: okRoutes }).ctx;
    const sf = (await H.create_frame(fc, { makeType: "storyboard", presetId: "sb-wide" } as never)) as { frameId: string };
    const sfCustom = (await H.create_frame(fc, { makeType: "storyboard", presetId: "sb-wide", background: "#334455" } as never)) as { frameId: string };
    const adf = (await H.create_frame(fc, { makeType: "ad", presetId: "ad-square" } as never)) as { frameId: string };
    expect([getFrame(fDoc, sf.frameId)!.background, getFrame(fDoc, sfCustom.frameId)!.background, getFrame(fDoc, adf.frameId)!.background]).toEqual(["#151515", "#334455", "#ffffff"]);

    const cClear = makeTestCtx({ routes: okRoutes }).ctx;
    placeItem(cClear.canvas!, { itemId: "lib-9", itemKind: "image", x: 0, y: 0, width: 800, height: 600 }, LOCAL);
    await H.make_storyboard(cClear, sbInput([{ caption: "a" }, { caption: "b" }], {}, "sb-square"));
    expect(makeFrames(cClear.canvas!, NEW)[0]!.left - 540).toBeGreaterThan(400);

    await expect(H.make_storyboard(makeTestCtx({ routes: okRoutes }).ctx, { title: "x", presetId: "clip-wide", shots: [{ caption: "a" }] } as never)).rejects.toThrow(/sb-wide/);
    const c403 = makeTestCtx({ routes: { ...okRoutes, "GET /items/lib-1": () => [403, { error: "not in allowed set" }] } });
    await expect(H.make_storyboard(c403.ctx, sbInput([{ caption: "a", itemId: "lib-1" }]))).rejects.toThrow(/allowed set/);
    expect(listFrames(c403.ctx.canvas!)).toHaveLength(0);
    const c501 = makeTestCtx({ routes: { ...okRoutes, "POST /makes": () => [501, { error: "makes are not built yet" }] } });
    await expect(H.make_storyboard(c501.ctx, sbInput([{ caption: "a" }, { caption: "b" }]))).rejects.toThrow(/not built yet/);
    expect(listFrames(c501.ctx.canvas!)).toHaveLength(0);
    await expect(H.make_storyboard(makeTestCtx({ canvas: null, routes: okRoutes }).ctx, sbInput([{ caption: "a" }]))).rejects.toThrow(/canvas conversation/);

    const s = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard;
    expect(s.safeParse({ title: "x", presetId: "sb-wide", shots: Array(25).fill({ caption: "a", durationS: 0.5 }) }).success).toBe(false);
    expect(s.safeParse({ title: "x", presetId: "sb-wide", shots: Array(5).fill({ caption: "a", durationS: 13 }) }).success).toBe(false);
  });
});

describe("W1-A shot 1 reuse, refusals and fall-through", () => {
  it("reuses selected or explicit empty frame (and its draft make or custom size) as shot 1", async () => {
    const doc = createCanvasDoc(), f = handFrame(doc, "sb-scope"), before = getFrame(doc, f)!;
    const { ctx, calls } = makeTestCtx({ canvas: doc, selected: [f], routes: okRoutes });
    const out = parse(await H.make_storyboard(ctx, shotsN(8)));
    expect(out).toMatchObject({ reusedFrameId: f });
    expect(out.frameIds[0]).toBe(f);
    const frames = makeFrames(doc, NEW);
    expect(frames).toHaveLength(8);
    expect(frames[0]).toMatchObject({ id: f, left: before.left, top: before.top, presetId: "sb-scope", page: 0, shotCaption: "Shot caption 1" });
    frames.slice(1).forEach((s, i) => expect(s).toMatchObject({ width: 1920, height: 804, presetId: "sb-scope", top: before.top, left: before.left + (i + 1) * 2000, page: i + 1 }));
    expect(calls.find((c) => c.method === "POST")!.body).toMatchObject({ frameId: f, makeType: "storyboard" });
    expect(ctx.budget.maker?.nodes).toBe(7);

    const dDraft = createCanvasDoc(), fd = handFrame(dDraft); setFrameMake(dDraft, fd, OLD, LOCAL);
    const cd = makeTestCtx({ canvas: dDraft, selected: [fd], routes: { ...okRoutes, [`GET /makes/${OLD}`]: () => [200, { make: makeRow(OLD, fd) }] } });
    expect(parse(await H.make_storyboard(cd.ctx, shotsN(3)))).toMatchObject({ makeId: OLD });
    expect(cd.calls.some((c) => c.method === "POST")).toBe(false);

    const dExp = createCanvasDoc(), fe = handFrame(dExp);
    expect(parse(await H.make_storyboard(makeTestCtx({ canvas: dExp, selected: [fe], routes: okRoutes }).ctx, shotsN(2, { frameId: fe }))).frameIds[0]).toBe(fe);

    const dCust = createCanvasDoc(), fc = handFrame(dCust);
    resizeFrame(dCust, fc, { presetId: "custom", width: 1600, height: 900 }, LOCAL);
    expect(parse(await H.make_storyboard(makeTestCtx({ canvas: dCust, selected: [fc], routes: okRoutes }).ctx, shotsN(3))).reusedFrameId).toBe(fc);
    expect(makeFrames(dCust, NEW).map((x) => [x.presetId, x.width, x.height])).toEqual(Array(3).fill(["custom", 1600, 900]));
  });

  it("falls through on unusable selection and refuses unusable explicit frameId", async () => {
    const cases: [string, (doc: Y.Doc, f: string) => string[], Record<string, RouteFn>?][] = [
      ["locked", (d, f) => (setLocked(d, [f], true, LOCAL), [f])],
      ["has layers", (d, f) => (addText(d, { frameId: f, text: "x", width: 100, height: 40 }, LOCAL), [f])],
      ["two frames", (d, f) => [f, handFrame(d, "sb-wide", { x: 5000, y: 9000 })]],
      ["card selected", (d) => [placeItem(d, { itemId: "lib-9", itemKind: "image", x: 0, y: 0, width: 400, height: 300 }, LOCAL)]],
      ["non-sb frame", (d) => [createFrame(d, { makeType: "ad", presetId: "ad-wide", x: 5000, y: 9000 }, LOCAL)]],
      ["multi-frame make", (d, f) => { setFrameMake(d, f, OTHER, LOCAL); joinMake(d, createFrame(d, { makeType: "storyboard", presetId: "sb-wide", x: 9000, y: 3000 }, LOCAL), OTHER, 1, LOCAL); return [f]; }],
      ["saved make", (d, f) => (setFrameMake(d, f, OLD, LOCAL), [f]), { [`GET /makes/${OLD}`]: () => [200, { make: makeRow(OLD, "x", { status: "saved", itemId: "u_" + "1".repeat(32), rev: 2 }) }] }],
      ["bad preset", (d, f) => (docInternals.patch(d, "artboards", f, { presetId: "ad-square" }), [f])],
      ["blocked row", (d, f) => (placeItem(d, { itemId: "lib-9", itemKind: "image", x: 7000, y: 3000, width: 400, height: 300 }, LOCAL), [f])],
    ];
    for (const [name, setup, extra] of cases) {
      const doc = createCanvasDoc(), f = handFrame(doc), sel = setup(doc, f), kept = JSON.stringify(getFrame(doc, f));
      const out = parse(await H.make_storyboard(makeTestCtx({ canvas: doc, selected: sel, routes: { ...okRoutes, [`GET /makes/${OTHER}`]: () => [200, { make: makeRow(OTHER, f) }], ...extra } }).ctx, shotsN(2)));
      expect(out.frameIds, name).not.toContain(f);
      expect(out.reusedFrameId ?? null, name).toBeNull();
      expect(JSON.stringify(getFrame(doc, f)), name).toBe(kept);
    }

    const refuseCases: [string, (d: Y.Doc, f: string) => void, RegExp, Record<string, RouteFn>?][] = [
      ["locked", (d, f) => setLocked(d, [f], true, LOCAL), /locked/],
      ["has layers", (d, f) => void addText(d, { frameId: f, text: "x", width: 100, height: 40 }, LOCAL), /layers/],
      ["saved make", (d, f) => setFrameMake(d, f, OLD, LOCAL), /saved|built/, { [`GET /makes/${OLD}`]: () => [200, { make: makeRow(OLD, "x", { status: "saved", rev: 1 }) }] }],
      ["multi-frame make", (d, f) => { setFrameMake(d, f, OTHER, LOCAL); joinMake(d, createFrame(d, { makeType: "storyboard", presetId: "sb-wide", x: 9000, y: 3000 }, LOCAL), OTHER, 1, LOCAL); }, /shots|frames/],
      ["ad frame", () => {}, /storyboard/],
      ["bad preset", (d, f) => docInternals.patch(d, "artboards", f, { presetId: "ad-square" }), /not a storyboard preset/],
      ["blocked row", (d) => void placeItem(d, { itemId: "lib-9", itemKind: "image", x: 7000, y: 3000, width: 400, height: 300 }, LOCAL), /not free/],
      ["caption band", (d) => void placeItem(d, { itemId: "lib-9", itemKind: "image", x: 7000, y: 3000 + 540 + 90, width: 400, height: 100 }, LOCAL), /not free/],
    ];
    for (const [name, setup, why, extra] of refuseCases) {
      const doc = createCanvasDoc(), f = name === "ad frame" ? createFrame(doc, { makeType: "ad", presetId: "ad-wide", x: 0, y: 0 }, LOCAL) : handFrame(doc);
      setup(doc, f);
      const count = listFrames(doc).length, c = makeTestCtx({ canvas: doc, selected: [f], routes: { ...okRoutes, ...extra } });
      await expect(H.make_storyboard(c.ctx, shotsN(2, { frameId: f })), name).rejects.toThrow(why);
      expect(listFrames(doc), name).toHaveLength(count);
      expect(c.calls.some((x) => x.method === "POST"), name).toBe(false);
    }

    const dUn = createCanvasDoc(), fu = handFrame(dUn);
    await expect(H.make_storyboard(makeTestCtx({ canvas: dUn, routes: okRoutes }).ctx, shotsN(2, { frameId: fu }))).rejects.toThrow(/not selected/);
    const dStale = createCanvasDoc(), cStale = makeTestCtx({ canvas: dStale, selected: ["01a26339-0000-7000-8000-000000000000"], routes: okRoutes });
    await expect(H.make_storyboard(cStale.ctx, shotsN(3, { frameId: "01a26339-0000-7000-8000-000000000000" }))).rejects.toThrow(/Nothing was made/);
    expect(cStale.calls).toHaveLength(0);
  });
});

describe("W1-A rollback and concurrent edit safety", () => {
  const failFlush = (ctx: ToolContext, edit: () => void, always = false) => {
    let n = 0;
    ctx.flush = async () => { if (n++ === 0) { edit(); throw new Error("sync did not answer"); } if (always) throw new Error("sync did not answer"); };
  };

  it("rolls back partial shot failures on reused, existing-make and fresh rows", async () => {
    const d1 = createCanvasDoc(), f1 = handFrame(d1); setShot(d1, f1, { shotTransition: "fade", shotCaption: "kept" }, LOCAL);
    const b1 = getFrame(d1, f1)!, c1 = makeTestCtx({ canvas: d1, selected: [f1], routes: okRoutes });
    await expect(H.make_storyboard(c1.ctx, badAt(8, 4, "INT. NIGHT"))).rejects.toThrow();
    expect(listFrames(d1).map((x) => x.id)).toEqual([f1]);
    expect(getFrame(d1, f1)).toEqual(b1);
    expect(frameChildren(d1, f1)).toHaveLength(0);
    // a run's cleanup never deletes a make: the one this call made is named as left behind
    expect(c1.calls.filter((c) => c.method === "DELETE")).toEqual([]);

    const d2 = createCanvasDoc(), f2 = handFrame(d2); setFrameMake(d2, f2, OLD, LOCAL);
    const g2 = createFrame(d2, { makeType: "storyboard", presetId: "sb-wide", x: -9000, y: 0 }, LOCAL); setFrameMake(d2, g2, OTHER, LOCAL);
    const c2 = makeTestCtx({ canvas: d2, selected: [f2], routes: { ...okRoutes, [`GET /makes/${OLD}`]: () => [200, { make: makeRow(OLD, f2) }] } });
    await expect(H.make_storyboard(c2.ctx, badAt(8, 4))).rejects.toThrow();
    expect(listFrames(d2).map((x) => x.id).sort()).toEqual([f2, g2].sort());
    expect(c2.calls.some((c) => c.method === "DELETE")).toBe(false);

    const d3 = createCanvasDoc(), c3 = makeTestCtx({ canvas: d3, routes: okRoutes });
    await expect(H.make_storyboard(c3.ctx, badAt(8, 4))).rejects.toThrow(`Cleanup was not complete: make ${NEW} was left behind with no frame linking it.`);
    expect(listFrames(d3)).toHaveLength(0);
    expect(c3.calls.filter((c) => c.method === "DELETE")).toEqual([]);
  });

  it("leaves a reused shot 1 that a person linked to another make while the board was saved: its caption and layers stay", async () => {
    const d = createCanvasDoc(), f = handFrame(d), c = makeTestCtx({ canvas: d, selected: [f], routes: okRoutes });
    // the board is written, then a person links shot 1 to another make before the sync server confirms the board
    failFlush(c.ctx, () => setFrameMake(d, f, OTHER, LOCAL));
    const err = await H.make_storyboard(c.ctx, sbInput([{ caption: "Opening", text: "INT. NIGHT" }, { caption: "Second" }])).then(() => null, (e: Error) => e);
    expect(err?.message).toBe(`The storyboard could not be made. Cleanup was not complete: frame ${f} was left as it is: it links make ${OTHER} now; make ${NEW} was left behind with no frame linking it.`);
    expect(listFrames(d).map((x) => x.id)).toEqual([f]); // the new shot is taken back
    expect(getFrame(d, f)).toMatchObject({ makeId: OTHER, shotCaption: "Opening" });
    expect(frameChildren(d, f).map((n) => n.type)).toEqual(["text"]);
    expect(c.calls.filter((x) => x.method === "DELETE")).toEqual([]); // no frame links it, and it is left behind
  });

  it("handles POST races, 200 existing makes, concurrent edits, locks, moved layers and failed cleanup", async () => {
    for (const [label, mutate, re] of [
      ["added layer", (d: Y.Doc, f: string) => void addText(d, { frameId: f, text: "hi", width: 100, height: 40 }, LOCAL), /changed/],
      ["preset changed", (d: Y.Doc, f: string) => resizeFrame(d, f, { presetId: "custom", width: 1920, height: 1080 }, LOCAL), /preset changed/],
    ] as const) {
      const d = createCanvasDoc(), f = handFrame(d);
      const c = makeTestCtx({ canvas: d, selected: [f], routes: { ...okRoutes, "POST /makes": (x) => (mutate(d, f), [201, { make: makeRow(NEW, x.body.frameId) }]) } });
      const err = await H.make_storyboard(c.ctx, shotsN(3)).then(() => null, (e: Error) => e);
      expect(err?.message, label).toMatch(re);
      expect(err?.message, label).toMatch(new RegExp(`make ${NEW} was left behind with no frame linking it\\.$`));
      expect(c.calls.some((x) => x.method === "DELETE"), label).toBe(false);
    }

    const d200 = createCanvasDoc(), f200 = handFrame(d200);
    const c200 = makeTestCtx({ canvas: d200, selected: [f200], routes: { "POST /makes": (x) => [200, { make: makeRow(OLD, x.body.frameId) }], [`DELETE /makes/${OLD}`]: () => [200, {}] } });
    failFlush(c200.ctx, () => {});
    await expect(H.make_storyboard(c200.ctx, shotsN(8))).rejects.toThrow();
    expect(c200.calls.some((c) => c.method === "DELETE")).toBe(false);

    const outRow = { kind: "png", media: { root: "store", path: `makes/${OLD}/a.png` }, width: 10, height: 10, bytes: 1, rev: 1, createdAt: "t" };
    const cExp = makeTestCtx({ canvas: d200, selected: [f200], routes: { "POST /makes": (x) => [200, { make: makeRow(OLD, x.body.frameId, { outputs: [outRow] }) }] } });
    await expect(H.make_storyboard(cExp.ctx, shotsN(3))).rejects.toThrow(/saved or exported/);

    const cPanel = makeTestCtx({ canvas: d200, selected: [f200], routes: { "POST /makes": (x) => (setFrameMake(d200, f200, OLD, LOCAL), [200, { make: makeRow(OLD, x.body.frameId) }]) } });
    expect(parse(await H.make_storyboard(cPanel.ctx, shotsN(3)))).toMatchObject({ makeId: OLD, reusedFrameId: f200 });

    const dConc = createCanvasDoc(), fc = handFrame(dConc); setShot(dConc, fc, { shotCaption: "Old", shotTransition: "fade" }, LOCAL);
    const cConc = makeTestCtx({ canvas: dConc, selected: [fc], routes: okRoutes });
    failFlush(cConc.ctx, () => { setShot(dConc, fc, { shotCaption: "User edit", shotTransition: "cut" }, LOCAL); setFrameMake(dConc, fc, OTHER, LOCAL); });
    await expect(H.make_storyboard(cConc.ctx, shotsN(8))).rejects.toThrow(`frame ${fc} was left as it is: it links make ${OTHER} now`);
    expect(getFrame(dConc, fc)).toMatchObject({ shotCaption: "User edit", shotTransition: "cut", makeId: OTHER });
    // linked to another make, the frame is that make's now: the rollback leaves it whole, the shot type this call wrote too
    expect("shotType" in getFrame(dConc, fc)!).toBe(true);

    const dB3 = createCanvasDoc(), oldF = createFrame(dB3, { makeType: "ad", presetId: "ad-square", x: -9000, y: 0 }, AGENT);
    const older = addText(dB3, { frameId: oldF, text: "older", width: 200, height: 40 }, AGENT);
    const cB3 = makeTestCtx({ canvas: dB3, routes: okRoutes });
    let shot2 = "";
    failFlush(cB3.ctx, () => { shot2 = makeFrames(dB3, NEW)[1]!.id; setParent(dB3, [older], shot2, LOCAL); });
    const eB3 = (await H.make_storyboard(cB3.ctx, shotsN(8)).catch((e: Error) => e)) as Error;
    expect(eB3.message).toContain(shot2);
    expect(makeFrames(dB3, NEW).map((x) => x.id)).toEqual([shot2]);
    expect(cB3.calls.some((c) => c.method === "DELETE")).toBe(false);

    const dLk = createCanvasDoc(), cLk = makeTestCtx({ canvas: dLk, routes: okRoutes });
    let shot3 = "";
    failFlush(cLk.ctx, () => { shot3 = makeFrames(dLk, NEW)[2]!.id; setLocked(dLk, [shot3], true, LOCAL); });
    const eLk = (await H.make_storyboard(cLk.ctx, shotsN(8)).catch((e: Error) => e)) as Error;
    expect(eLk.message).toMatch(new RegExp(`locked.*${shot3}|${shot3}.*locked`));
    expect(cLk.calls.some((c) => c.method === "DELETE")).toBe(false);

    const dMv = createCanvasDoc(), fm = handFrame(dMv), ad = createFrame(dMv, { makeType: "ad", presetId: "ad-square", x: -9000, y: 0 }, LOCAL);
    const cMv = makeTestCtx({ canvas: dMv, selected: [fm], routes: okRoutes });
    failFlush(cMv.ctx, () => setParent(dMv, frameChildren(dMv, fm).map((n) => n.id), ad, LOCAL));
    await expect(H.make_storyboard(cMv.ctx, sbInput([{ caption: "a", text: "hello" }, { caption: "b" }]))).rejects.toThrow();
    expect(frameChildren(dMv, ad)).toEqual([]);

    const cAlways = makeTestCtx({ routes: okRoutes });
    failFlush(cAlways.ctx, () => {}, true);
    await expect(H.make_storyboard(cAlways.ctx, shotsN(8))).rejects.toThrow(`make ${NEW} was left behind: the sync server did not confirm the cleanup, so a frame may still link it.`);
    expect(cAlways.calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});
