import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addText, agentCreateSection, createCanvasDoc, createFrame, frameChildren, getFrame, listFrames, moveBy, ops, PLACEMENT_GAP, setFrameMake, setLocked } from "@stash/doc";
import { APP_MAKER_TOOL_INPUTS, MOTION_MAKER_TOOL_INPUTS, SITE_REVIEW_VIEWS, STORYBOARD_MAKER_TOOL_INPUTS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { MAX_VIEW_CALLS, TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { MAKE_D as MAKE, makeTestCtx, parseUntrusted as parse, siteState as mkSiteState, siteVersion, TINY_JPEG as JPEG, UNDO_RECORD_ROUTES, withMcpClient, type ApiCall, type RouteFn } from "./helpers";

const ME = "agent:chat" as const;
const makeRow = (c: ApiCall) => ({ id: MAKE, canvasId: "main", frameId: c.body.frameId, makeType: c.body.makeType, title: c.body.title, status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });
const nodesUsed = (ctx: ToolContext) => ctx.budget.maker?.nodes ?? 0;
const deletes = (calls: ApiCall[]) => calls.filter((c) => c.method === "DELETE");
const refused: RouteFn = () => [403, { error: "the agent may use only items the user selected" }];
const failed: RouteFn = () => [500, { error: "boom" }];
const syncDown = () => Promise.reject(new Error("sync down"));
const imageItem = { id: "lib-1", kind: "image", title: "x", cover: { media: { root: "library", path: "media/a.jpg" }, width: 800, height: 600 }, payload: { media: { root: "library", path: "media/a.jpg" }, width: 800, height: 600 } };
const fontItem = { id: "font-1", kind: "font-family", title: "Söhne", cover: null, assets: [], payload: { family: "Söhne", files: [{ label: "Regular", media: { root: "library", path: "f/s.woff2" }, style: "normal", format: "woff2", variable: false }] } };
const ctxFor = (routes: Record<string, RouteFn> = {}, opts: Parameters<typeof makeTestCtx>[0] = {}) => {
  const r = makeTestCtx({ ...opts, routes });
  return { ...r, doc: r.ctx.canvas as Y.Doc };
};

describe("maker node budget refunds & rollback sync", () => {
  it("refunds node units on refused/failed app screens, storyboard and clip; keeps units on locked/sync-down rollback", async () => {
    const appIn = APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A", referenceItemId: "lib-1" }, { name: "B" }] }) as never;
    const a1 = ctxFor({ "GET /items/lib-1": refused });
    await expect(H.make_app_screens(a1.ctx, appIn)).rejects.toThrow(/may use only/);
    expect([listFrames(a1.doc), nodesUsed(a1.ctx)]).toEqual([[], 0]);
    const a2 = ctxFor({ "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": failed });
    await expect(H.make_app_screens(a2.ctx, appIn)).rejects.toThrow(/boom/);
    expect([listFrames(a2.doc), nodesUsed(a2.ctx)]).toEqual([[], 0]);

    let flushes = 0;
    const aFlush = ctxFor({ "POST /makes": (c) => [201, { make: makeRow(c) }] }, { flush: () => (++flushes, syncDown()) });
    await expect(H.make_app_screens(aFlush.ctx, APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A" }, { name: "B" }] }) as never)).rejects.toThrow(new RegExp(`^The app screens could not be made\\. Cleanup was not complete: nodes \\S+, \\S+ may still be on the canvas: the sync server did not confirm their removal; make ${MAKE} was left behind: the sync server did not confirm the cleanup, so a frame may still link it\\.$`));
    expect(flushes).toBe(2);
    expect(nodesUsed(aFlush.ctx)).toBeGreaterThan(0);
    expect(deletes(aFlush.calls)).toEqual([]);

    const sbIn = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId: "sb-wide", shots: [{ caption: "a", itemId: "lib-1", text: "Hi" }, { caption: "b" }] }) as never;
    const s1 = ctxFor({ "GET /items/lib-1": refused });
    await expect(H.make_storyboard(s1.ctx, sbIn)).rejects.toThrow(/may use only/);
    expect(nodesUsed(s1.ctx)).toBe(0);
    const s2 = ctxFor({ "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": failed });
    await expect(H.make_storyboard(s2.ctx, sbIn)).rejects.toThrow(/boom/);
    expect([listFrames(s2.doc), nodesUsed(s2.ctx)]).toEqual([[], 0]);

    const sb1 = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId: "sb-wide", shots: [{ caption: "a" }] }) as never;
    let lockDoc!: Y.Doc;
    const sLock = ctxFor({ "POST /makes": (c) => (setLocked(lockDoc, [c.body.frameId], true, "local-user"), [500, { error: "boom" }]) });
    lockDoc = sLock.doc;
    await expect(H.make_storyboard(sLock.ctx, sb1)).rejects.toThrow(/Cleanup was not complete/);
    expect([listFrames(lockDoc).length, nodesUsed(sLock.ctx)]).toEqual([1, 1]);

    const sFlush = ctxFor({ "POST /makes": failed }, { flush: syncDown });
    await expect(H.make_storyboard(sFlush.ctx, sb1)).rejects.toThrow();
    expect(nodesUsed(sFlush.ctx)).toBe(1);

    const clipIn = { presetId: "clip-wide", title: "Clip", segments: [{ itemId: "lib-1", durationS: 2 }] } as never;
    const c1 = ctxFor({ "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": failed });
    await expect(H.make_clip(c1.ctx, clipIn)).rejects.toThrow(/boom/);
    expect([listFrames(c1.doc), nodesUsed(c1.ctx)]).toEqual([[], 0]);
    const c2 = ctxFor({ "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": (c) => [201, { make: makeRow(c) }], [`PUT /makes/${MAKE}/clip`]: () => [409, { error: "the clip changed" }] });
    await expect(H.make_clip(c2.ctx, clipIn)).rejects.toThrow(/clip changed/);
    expect(nodesUsed(c2.ctx)).toBe(0);

    const cFlush = ctxFor({ "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": (c) => [201, { make: makeRow(c) }], [`PUT /makes/${MAKE}/clip`]: () => [409, { error: "the clip changed" }] }, { flush: syncDown });
    await expect(H.make_clip(cFlush.ctx, clipIn)).rejects.toThrow(new RegExp(`^the clip changed\\. Cleanup was not complete: frame \\S+ may still be on the canvas: the sync server did not confirm its removal; make ${MAKE} was left behind: the sync server did not confirm the cleanup, so a frame may still link it\\.$`));
    expect([nodesUsed(cFlush.ctx), deletes(cFlush.calls)]).toEqual([2, []]);
  });

  it("make_brand_kit names a frame it could not take back that links no make as left on the canvas, never as linking the make", async () => {
    // the person locks the new frame while the web API makes the make
    let lockDoc!: Y.Doc;
    const lockFrame = () => setLocked(lockDoc, listFrames(lockDoc).map((f) => f.id), true, "local-user");
    const c = ctxFor({ "POST /makes": (x) => (lockFrame(), [201, { make: makeRow(x) }]) });
    lockDoc = c.doc;
    // then the canvas cannot be read before the call links its make, so the frame links none
    let reads = 0;
    c.ctx.latest = async () => { if (++reads === 2) throw new Error("the sync did not answer"); };
    const err = await H.make_brand_kit(c.ctx, { name: "Ember" } as never).then(() => null, (e: Error) => e);
    const frameId = listFrames(lockDoc)[0]!.id;
    expect(getFrame(lockDoc, frameId)?.makeId ?? null).toBeNull();
    expect(err?.message).toBe(`tool failed. Cleanup was not complete: frame ${frameId} was left on the canvas: it or a layer in it is locked; make ${MAKE} was left behind with no frame linking it.`);

    // with no make at all (the web API refused it), a frame left on the canvas is named too
    const c2 = ctxFor({ "POST /makes": () => (lockFrame(), [500, { error: "boom" }]) });
    lockDoc = c2.doc;
    const err2 = await H.make_brand_kit(c2.ctx, { name: "Ember" } as never).then(() => null, (e: Error) => e);
    const frame2 = listFrames(lockDoc)[0]!.id;
    expect(err2?.message).toMatch(new RegExp(`boom.*Cleanup was not complete: frame ${frame2} was left on the canvas: it or a layer in it is locked\\.$`));
  });

  it("make_brand_kit and compose_ad keep the make on failure, name it, and handle locked frames / flush errors", async () => {
    const brandSpec = { name: "Ember", palette: [{ name: "Background", hex: "#f5f2ec", role: "background" }, { name: "Text", hex: "#111111", role: "text" }], typefaces: [{ role: "display", family: "Geist", fontItemId: null, weights: [700] }], baseSize: 16, scaleRatio: 1.25, radius: 12, assets: [], voice: [], sourceItemIds: ["lib-1"] };
    const deriveFails: RouteFn = () => [400, { error: "img-1 is not a font-family item" }];
    // a make this call made is left behind (a run's cleanup never deletes one); one the web API had already is kept
    const keptFree = (status: number) => new RegExp(status === 201 ? `make ${MAKE} was left behind with no frame linking it` : `make ${MAKE} was kept: it was there before this call`);

    for (const status of [201, 200]) {
      const c = ctxFor({ "POST /makes": (x) => [status, { make: makeRow(x) }], [`POST /makes/${MAKE}/brand-kit`]: deriveFails });
      const err = await H.make_brand_kit(c.ctx, { name: "Ember", fontItemIds: ["img-1"] } as never).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/not a font-family/);
      expect(err?.message).toMatch(keptFree(status));
      expect([listFrames(c.doc), deletes(c.calls)]).toEqual([[], []]);
    }

    let lockDoc!: Y.Doc;
    const cLock = ctxFor({ "POST /makes": (x) => [201, { make: makeRow(x) }], [`POST /makes/${MAKE}/brand-kit`]: () => (setLocked(lockDoc, listFrames(lockDoc).map((f) => f.id), true, "local-user"), [400, { error: "img-1 is not a font-family item" }]) });
    lockDoc = cLock.doc;
    await expect(H.make_brand_kit(cLock.ctx, { name: "Ember", fontItemIds: ["img-1"] } as never)).rejects.toThrow(new RegExp(`frame \\S+ was left on the canvas: it or a layer in it is locked; make ${MAKE} was left behind: frame \\S+ links it\\.$`));
    expect([listFrames(lockDoc).length, deletes(cLock.calls)]).toEqual([1, []]);

    const cFlush = ctxFor({ "POST /makes": (x) => [201, { make: makeRow(x) }], [`POST /makes/${MAKE}/brand-kit`]: (x) => (x.body.action === "derive" ? [200, { makeId: MAKE, rev: 1, spec: brandSpec, madeFrom: [], plan: [], notes: [] }] : [200, { makeId: MAKE, rev: 2, outputs: [] }]) }, { flush: syncDown });
    const fErr = await H.make_brand_kit(cFlush.ctx, { name: "Ember" } as never).then(() => null, (e: Error) => e);
    expect(fErr?.message).toMatch(/^tool failed\. /);
    // the sync never answered, so the frame's removal is not known to have reached the canvas
    expect(fErr?.message).toMatch(new RegExp(`Cleanup was not complete: frame \\S+ may still be on the canvas: the sync server did not confirm its removal; make ${MAKE} was left behind: the sync server did not confirm the cleanup, so a frame may still link it\\.$`));
    expect(deletes(cFlush.calls)).toEqual([]);

    for (const status of [201, 200]) {
      const c = ctxFor({ "POST /makes": (x) => [status, { make: makeRow(x) }], [`POST /makes/${MAKE}/brand-kit`]: refused });
      const err = await H.compose_ad(c.ctx, { presetId: "ad-square", headline: "Hi" } as never).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/may use only/);
      expect(err?.message).toMatch(keptFree(status));
      expect([listFrames(c.doc), deletes(c.calls)]).toEqual([[], []]);
    }
  });
});

describe("build_site under maxCardCanvasBytes", () => {
  const SITE_SPEC = { title: "Drop", lang: "en", palette: [], fontItemIds: [], mode: "static", pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>Hi</p>" }] }] };
  const pages = [{ path: "index", title: "Home", sections: [{ html: '<section class="p-8"><h1>Hi</h1></section>' }] }];
  function sizes(doc: Y.Doc) {
    const scratch = new Y.Doc({ gc: doc.gc });
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    scratch.clientID = doc.clientID;
    const id = createFrame(scratch, { makeType: "site", presetId: "site-desktop", name: "Drop", x: 0, y: 0 }, ME);
    const frame = Y.encodeStateAsUpdate(scratch).byteLength;
    setFrameMake(scratch, id, MAKE, ME);
    const linked = Y.encodeStateAsUpdate(scratch).byteLength;
    scratch.destroy();
    return { frame, linked };
  }

  it("refuses before POST when frame or frame+link exceeds cap, and handles canvas growth / sync errors during build", async () => {
    for (const capOf of [(d: Y.Doc) => Y.encodeStateAsUpdate(d).byteLength, (d: Y.Doc) => sizes(d).frame]) {
      const c = ctxFor({ "POST /makes": (x) => [201, { make: makeRow(x) }] });
      c.ctx.config = { ...c.ctx.config, maxCardCanvasBytes: capOf(c.doc) };
      const before = Buffer.from(Y.encodeStateAsUpdate(c.doc));
      await expect(H.build_site(c.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/too large/);
      expect(Buffer.from(Y.encodeStateAsUpdate(c.doc)).equals(before)).toBe(true);
      expect([c.calls.filter((x) => x.method === "POST"), nodesUsed(c.ctx), c.ctx.budget.maker?.siteBuilds ?? 0]).toEqual([[], 0, 0]);
    }

    for (const [withSyncDown, msgRe, expNodes] of [
      [false, new RegExp(`too large[\\s\\S]*make ${MAKE} \\(rev 1\\) was kept with no frame linking it`), 0],
      [true, /was kept with no frame linking it \(the sync did not answer\)/, 1],
    ] as const) {
      let doc!: Y.Doc, agentFrame = "";
      const c = ctxFor({
        "POST /makes": (x) => ((agentFrame = x.body.frameId), [201, { make: makeRow(x) }]),
        [`POST /makes/${MAKE}/site/build`]: () => {
          createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Person", x: 9000, y: 9000 }, "local-user");
          return [200, { state: mkSiteState({ frameId: agentFrame, rev: 1, spec: SITE_SPEC }), version: siteVersion(1) }];
        },
      }, withSyncDown ? { flush: syncDown } : {});
      doc = c.doc;
      c.ctx.config = { ...c.ctx.config, maxCardCanvasBytes: sizes(doc).linked };
      await expect(H.build_site(c.ctx, { title: "Drop", pages } as never)).rejects.toThrow(msgRe);
      if (!withSyncDown) expect(listFrames(doc).map((f) => f.name)).toEqual(["Person"]);
      expect([deletes(c.calls), nodesUsed(c.ctx), c.ctx.budget.maker?.siteBuilds]).toEqual([[], expNodes, 1]);
    }

    // a person links the new frame to another make right before the cleanup reads the canvas: the frame stays theirs
    {
      const OTHER = "m_" + "7".repeat(32);
      let doc!: Y.Doc, agentFrame = "", built = false, after = 0;
      const c = ctxFor({
        "POST /makes": (x) => ((agentFrame = x.body.frameId), [201, { make: makeRow(x) }]),
        [`POST /makes/${MAKE}/site/build`]: () => {
          // the canvas grows while the site is built, so linking the frame would pass the cap
          createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Person", x: 9000, y: 9000 }, "local-user");
          built = true;
          return [200, { state: mkSiteState({ frameId: agentFrame, rev: 1, spec: SITE_SPEC }), version: siteVersion(1) }];
        },
      });
      doc = c.doc;
      c.ctx.config = { ...c.ctx.config, maxCardCanvasBytes: sizes(doc).linked };
      // reads of the canvas after the build: the link's, then the cleanup's, which brings the person's link
      c.ctx.latest = async () => { if (built && ++after === 2) setFrameMake(doc, agentFrame, OTHER, "local-user"); };
      const err = await H.build_site(c.ctx, { title: "Drop", pages } as never).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(new RegExp(`too large[\\s\\S]*frame ${agentFrame} was left on the canvas: it links make ${OTHER} now, and make ${MAKE} \\(rev 1\\) was kept with no frame linking it\\.$`));
      expect(listFrames(doc).filter((f) => f.name !== "Person").map((f) => [f.id, f.makeId])).toEqual([[agentFrame, OTHER]]);
      expect([deletes(c.calls), nodesUsed(c.ctx)]).toEqual([[], 1]);
    }

    let doc2!: Y.Doc;
    const c2 = ctxFor({
      "POST /makes": (x) => (createFrame(doc2, { makeType: "site", presetId: "site-desktop", name: "Person", x: 9000, y: 9000 }, "local-user"), [201, { make: makeRow(x) }]),
    });
    doc2 = c2.doc;
    c2.ctx.config = { ...c2.ctx.config, maxCardCanvasBytes: sizes(doc2).linked };
    await expect(H.build_site(c2.ctx, { title: "Drop", pages } as never)).rejects.toThrow(new RegExp(`Nothing was built\\. Cleanup was not complete: make ${MAKE} was left behind with no frame linking it\\.$`));
    expect([listFrames(doc2).map((f) => f.name), c2.calls.map((x) => `${x.method} ${x.path}`), nodesUsed(c2.ctx), c2.ctx.budget.maker?.siteBuilds ?? 0]).toEqual([["Person"], ["POST /makes"], 0, 0]);

    const cUndo = ctxFor({ "POST /makes": failed }, { flush: syncDown });
    const uErr = await H.build_site(cUndo.ctx, { title: "Drop", pages } as never).then(() => null, (e: Error) => e);
    expect([listFrames(cUndo.doc), nodesUsed(cUndo.ctx), cUndo.ctx.budget.maker?.siteBuilds ?? 0]).toEqual([[], 1, 0]);
    expect(uErr?.message).toMatch(/boom/);
  });
});

describe("audit3 miscellaneous fixes", () => {
  it("add_text after font fetch, animate_nodes steps:[], estimate_generation anchor, remove_nodes cascade, view_frame refunds & receipt cap", async () => {
    let doc!: Y.Doc, frameId = "", move = false;
    const cFont = ctxFor({ "GET /items/font-1": () => [200, { item: fontItem }] }, { during: (c) => { if (move && c.path.startsWith("/items/font-1")) moveBy(doc, [frameId], 0, 300, "local-user"); } });
    doc = cFont.doc;
    frameId = ((await H.create_frame(cFont.ctx, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 })) as { frameId: string }).frameId;
    const first = (await H.add_text(cFont.ctx, { frameId, text: "Head", y: 100 })) as { y: number; height: number };
    move = true;
    const body = (await H.add_text(cFont.ctx, { frameId, text: "Body", style: { fontItemId: "font-1" } })) as { y: number };
    expect([getFrame(doc, frameId)!.top, body.y]).toEqual([300, first.y + first.height + Math.round(Math.round(1080 * 0.06) / 2)]);

    const dAnim = createCanvasDoc(), fAnim = createFrame(dAnim, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, ME);
    const tAnim = addText(dAnim, { frameId: fAnim, text: "Headline", width: 400, height: 60, y: 40 }, ME);
    expect(parse(await H.animate_nodes(ctxFor({}, { canvas: dAnim }).ctx, MOTION_MAKER_TOOL_INPUTS.animate_nodes.parse({ frameId: fAnim, set: [{ nodeId: tAnim, steps: [] }] }) as never)).nodes).toEqual([expect.objectContaining({ nodeId: tAnim, steps: 0, endsAtS: 0 })]);

    const dAnc = createCanvasDoc(), fAnc = createFrame(dAnc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, "local-user");
    const lay = addText(dAnc, { frameId: fAnc, text: "Hi", x: 100, y: 100, width: 200, height: 60 }, "local-user");
    const cAnc = ctxFor({ "POST /generate/estimate": () => [200, { estimate: { credits: 1 } }] }, { canvas: dAnc, selected: [lay] });
    await H.estimate_generation(cAnc.ctx, { mode: "generate", prompt: "a chair", loose: true } as never);
    const fObj = getFrame(dAnc, fAnc)!;
    expect(cAnc.calls[0]!.body.canvas).toMatchObject({ x: fObj.left + fObj.width / 2 + PLACEMENT_GAP, y: fObj.top, align: "left" });

    const dSec = createCanvasDoc(), item = ops.placeItem(dSec, { itemId: "lib-1", itemKind: "image", x: 0, y: 0, width: 100, height: 100, cache: { title: "x", width: 100, height: 100 } }, "local-user");
    agentCreateSection(dSec, { name: "Group", nodeIds: [item] }, ME);
    const cSec = ctxFor({ "POST /generate/estimate": () => [200, { estimate: { credits: 1 } }] }, { canvas: dSec, selected: [item] });
    await H.estimate_generation(cSec.ctx, { mode: "generate", prompt: "a chair", loose: true } as never);
    expect(cSec.calls[0]!.body.canvas).toMatchObject({ x: 50 + PLACEMENT_GAP, y: 0 });

    const dRm = createCanvasDoc(), fBig = createFrame(dRm, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, ME);
    for (let i = 0; i < 30; i++) addText(dRm, { frameId: fBig, text: `t${i}`, x: 10, y: 10 + i * 20, width: 100, height: 20 }, ME);
    const cRm = ctxFor(UNDO_RECORD_ROUTES, { canvas: dRm });
    await expect(H.remove_nodes(cRm.ctx, { nodeIds: [fBig] })).rejects.toThrow(/at most 20 nodes/);
    expect([getFrame(dRm, fBig) !== null, frameChildren(dRm, fBig).length, cRm.ctx.budget.removals]).toEqual([true, 30, 0]);
    const fSm = createFrame(dRm, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0, name: "Sm" }, ME);
    for (let i = 0; i < 5; i++) addText(dRm, { frameId: fSm, text: `t${i}`, x: 10, y: 10 + i * 20, width: 100, height: 20 }, ME);
    await H.remove_nodes(cRm.ctx, { nodeIds: [fSm] });
    expect([getFrame(dRm, fSm), cRm.ctx.budget.removals]).toEqual([null, 6]);

    const dVf = createCanvasDoc(), fVf = createFrame(dVf, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, ME);
    const c400 = ctxFor({ "POST /agent/view": () => [400, { error: "site requires one site without timesMs: a selected one, or one built or changed in this chat" }] }, { canvas: dVf });
    await expect(H.view_frame(c400.ctx, { frameIds: [fVf], site: {} } as never)).rejects.toThrow(/site requires/);
    expect(c400.ctx.budget.views).toBe(0);
    const c409 = ctxFor({ "POST /agent/view": () => [409, { error: "the run has ended" }] }, { canvas: dVf });
    await expect(H.view_frame(c409.ctx, { frameIds: [fVf] } as never)).rejects.toThrow(/run has ended/);
    expect(c409.ctx.budget.views).toBe(1);

    const hash = createHash("sha256").update(JPEG, "base64").digest("hex") + "\n";
    const dir = mkdtempSync(join(tmpdir(), "stash-receipts-w3-")), conf = join(dir, ".gemini", "config");
    mkdirSync(conf, { recursive: true });
    const file = join(conf, `views-${randomUUID()}.sha256`);
    writeFileSync(file, hash.repeat(MAX_VIEW_CALLS * 6 + SITE_REVIEW_VIEWS * 2), { mode: 0o600 });
    const prev = process.env.STASH_AGY_VIEWS;
    process.env.STASH_AGY_VIEWS = file;
    try {
      const cRec = ctxFor({ "POST /agent/view": () => [200, { images: [{ frameId: "f", name: "Site", width: 10, height: 10, mimeType: "image/jpeg", data: JPEG }], skipped: [] }] });
      const rf = createFrame(cRec.doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, ME);
      await withMcpClient(cRec.ctx, async (client) => {
        for (let i = 0; i < SITE_REVIEW_VIEWS; i++) expect((await client.callTool({ name: "view_frame", arguments: { frameIds: [rf] } })).isError).toBeFalsy();
        expect(readFileSync(file, "utf8")).toBe(hash.repeat(MAX_VIEW_CALLS * 6 + SITE_REVIEW_VIEWS * 3));
        expect((await client.callTool({ name: "view_frame", arguments: { frameIds: [rf] } })).isError).toBe(true);
      });
    } finally {
      if (prev === undefined) delete process.env.STASH_AGY_VIEWS; else process.env.STASH_AGY_VIEWS = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
