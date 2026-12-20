import { addLayer, addText, createFrame, frameChildren, getFrame, listFrames, LOCAL, makeFrames, moveBy, remove, setFrameMake, setLocked } from "@stash/doc";
import { APP_MAKER_TOOL_INPUTS, MOTION_MAKER_TOOL_INPUTS, STORYBOARD_MAKER_TOOL_INPUTS } from "@stash/schema";
import { beforeEach, expect, it } from "vitest";
import * as Y from "yjs";
import { CanvasWriteRefused, ToolError } from "../src/errors";
import { motionRenderWait } from "../src/maker/motion";
import { TOOL_HANDLERS as H } from "../src/tools";
import { noteOwnCopy, noteWrite, writeMark } from "../src/write-marks";
import { MAKE_D, makeSiteFrame, makeTestCtx, parseUntrusted as parse, siteMake, siteState, siteVersion, type ApiCall, type RouteFn } from "./helpers";

// A maker tool that waits on the web API can outlast this run's copy of the canvas: another call's refused write makes
// the peer reload it from the sync server. The tool's later writes go to the reloaded copy, after it checked there what
// it works on, and the copy it confirms is that one: a write to the dropped copy never reaches the canvas. What the tool
// wrote to the dropped copy before it waited must be on the server, or the tool fails rather than go on without it.

const MAKE = "m_" + "e".repeat(32), JOB = "r_" + "f".repeat(32), AGENT = "agent:chat" as const;
const makeRow = (c: ApiCall) => ({ id: MAKE, canvasId: "main", frameId: c.body.frameId, makeType: c.body.makeType, title: c.body.title, status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });
const imageItem = { id: "lib-1", kind: "image", title: "x", cover: { media: { root: "library", path: "media/a.jpg" }, width: 800, height: 600 }, payload: { media: { root: "library", path: "media/a.jpg" }, width: 800, height: 600 } };
const brandSpec = { name: "Ember", palette: [{ name: "Background", hex: "#f5f2ec", role: "background" }, { name: "Text", hex: "#111111", role: "text" }], typefaces: [{ role: "display", family: "Geist", fontItemId: null, weights: [700] }], baseSize: 16, scaleRatio: 1.25, radius: 12, assets: [], voice: [], sourceItemIds: [] };
const adSpec = { templateId: "overlay", headline: "Hi", colors: { background: "#111111", text: "#fdfdfd", accent: "#ff5500", onAccent: "#111111" }, font: { family: "Geist", fontItemId: null } };

const SERVER = Symbol("server");
const ownClock = (d: Y.Doc, client: number) => Y.decodeStateVector(Y.encodeStateVector(d)).get(client) ?? 0;
const REFUSED = "the change did not reach the canvas: the sync server refused a change because the canvas changed first (someone else removed, edited, moved, relinked or filled the entries it rests on) and kept that change; this run's copy of the canvas was reloaded, so look at the canvas again";
/**
 * A tool context whose canvas copy the test reloads, as the peer does. A stand-in sync server stores what the current
 * copy writes, until `lose` makes it drop the rest (as it does behind a write it refused); `reload` swaps in a fresh copy
 * of what it holds and keeps the dropped one, so the test can see nothing more lands there. As the peer does, each write
 * is marked for the tool call that made it (write-marks.ts), and a flush of a dropped copy confirms the call's writes
 * there from what the server holds, or rejects.
 */
function reloadable(routes: (r: { reload: () => void; lose: () => void }) => Record<string, RouteFn>, seed?: (doc: Y.Doc) => void, opts: { selected?: string[]; reloadAfterRefusal?: boolean } = {}) {
  const server = new Y.Doc(), flushed: Y.Doc[] = [];
  let current = new Y.Doc(), dropped: Y.Doc | null = null, droppedAt: Uint8Array | null = null, losing = false, refused = false;
  // every copy is this run's, as the peer's are (write-marks.ts ownClients): what the server doc writes is someone else's
  const own = new Set<number>();
  noteOwnCopy(current, own);
  seed?.(current);
  Y.applyUpdate(server, Y.encodeStateAsUpdate(current));
  const watch = (copy: Y.Doc) => copy.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin === SERVER) return;
    noteWrite(copy, { clock: ownClock(copy, copy.clientID), epoch: 0, at: 0 });
    if (copy === current && !losing) Y.applyUpdate(server, u, SERVER);
  });
  watch(current);
  const reload = () => {
    const copy = new Y.Doc();
    noteOwnCopy(copy, own);
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(server), SERVER);
    watch(copy);
    dropped = current; droppedAt = Y.encodeStateAsUpdate(current); current = copy; losing = false;
  };
  // with reloadAfterRefusal, ready() reloads the copy after a refused flush, as the peer does
  const ready = async () => { if (opts.reloadAfterRefusal && refused) { refused = false; reload(); } };
  const { ctx, calls } = makeTestCtx({ routes: routes({ reload, lose: () => { losing = true; } }), ready, selected: opts.selected ?? [] });
  Object.defineProperty(ctx, "canvas", { get: () => current });
  ctx.flush = async (written) => {
    const copy = written ?? current, mark = writeMark(copy);
    flushed.push(copy);
    if (copy === current ? losing : !!mark && ownClock(server, copy.clientID) < mark.clock) { refused = true; throw new CanvasWriteRefused("Canvas removal refused", REFUSED); }
  };
  return {
    ctx, calls, current: () => current, server,
    /** Whether the tool wrote nothing to the dropped copy after the reload. */
    untouched: () => {
      expect(dropped).not.toBeNull();
      expect(Y.encodeStateAsUpdate(dropped!)).toEqual(droppedAt);
    },
    /** That, and the tool confirmed the current copy last. */
    clean: () => {
      expect(dropped).not.toBeNull();
      expect(Y.encodeStateAsUpdate(dropped!)).toEqual(droppedAt);
      expect(flushed.at(-1)).toBe(current);
      for (const d of flushed) expect([current, dropped]).toContain(d);
    },
  };
}

beforeEach(() => { motionRenderWait.pollMs = 5; motionRenderWait.maxMs = 2_000; });

it("make_clip links its frame and lays its poster on the copy reloaded while it waited for its make", async () => {
  let frameId = "";
  const r = reloadable(({ reload }) => ({
    "GET /items/lib-1": () => [200, { item: imageItem }],
    "POST /makes": (c) => (frameId = c.body.frameId, reload(), [201, { make: makeRow(c) }]),
    [`PUT /makes/${MAKE}/clip`]: (c) => [200, { make: { id: MAKE, title: "Clip", rev: 1, canvasId: "main", frameId, makeType: "clip" }, timeline: c.body.timeline, sources: {}, problems: [], job: null, output: null }],
  }));
  const out = parse(await H.make_clip(r.ctx, { presetId: "clip-wide", segments: [{ itemId: "lib-1", durationS: 2 }] } as never));
  expect(out.frameId).toBe(frameId);
  expect(getFrame(r.current(), frameId)?.makeId).toBe(MAKE);
  expect(listFrames(r.current()).map((f) => f.id)).toEqual([frameId]);
  expect(r.ctx.budget.maker?.nodes).toBe(2);
  r.clean();
});

it("make_app_screens links its first screen and makes the rest on the copy reloaded while it waited for its make", async () => {
  const r = reloadable(({ reload }) => ({ "POST /makes": (c) => (reload(), [201, { make: makeRow(c) }]) }));
  const out = parse(await H.make_app_screens(r.ctx, APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A" }, { name: "B" }] }) as never));
  expect(makeFrames(r.current(), MAKE).map((f) => f.id)).toEqual(out.frameIds);
  r.clean();
});

it.each(["its make", "its brand kit"] as const)("make_brand_kit writes to the copy reloaded while it waited for %s", async (when) => {
  const r = reloadable(({ reload }) => ({
    "POST /makes": (c) => (when === "its make" && reload(), [201, { make: makeRow(c) }]),
    [`POST /makes/${MAKE}/brand-kit`]: (c) => (c.body.action === "derive" ? (when === "its brand kit" && reload(), [200, { makeId: MAKE, rev: 1, spec: brandSpec, madeFrom: [], plan: [{ slot: "brand.bg", type: "swatch", hex: "#f5f2ec", label: "Background", swatchRole: "background", x: 10, y: 10, width: 300, height: 60 }], notes: [] }]) : [200, { makeId: MAKE, rev: 2, outputs: [] }]),
  }));
  const out = parse(await H.make_brand_kit(r.ctx, { name: "Ember" } as never));
  expect(getFrame(r.current(), out.frameId)?.makeId).toBe(MAKE);
  expect(out.nodes).toBe(1);
  r.clean();
});

it("compose_ad links its frame on the copy reloaded while it waited for its make", async () => {
  const r = reloadable(({ reload }) => ({
    "POST /makes": (c) => (reload(), [201, { make: makeRow(c) }]),
    [`POST /makes/${MAKE}/brand-kit`]: () => [200, { makeId: MAKE, spec: adSpec, madeFrom: [], plan: [], notes: [] }],
  }));
  const out = parse(await H.compose_ad(r.ctx, { presetId: "ad-square", headline: "Hi" } as never));
  expect(getFrame(r.current(), out.frameId)?.makeId).toBe(MAKE);
  r.clean();
});

// The #4 review of 8b00c76, blocker 2: a brand kit or an ad lays no plan on its frame once someone else changed it, and
// its cleanup leaves a frame it saw changed even when the change is gone from the canvas by then (here a person adds a
// layer while the call waits for the web API, and removes it again before the cleanup reads the canvas).
it.each(["make_brand_kit", "compose_ad"] as const)("%s leaves a frame it saw someone else change, even when the change is gone by its cleanup", async (tool) => {
  let frameId = "", layer = "", seen = false;
  const broadcast = (doc: Y.Doc) => Y.applyUpdate(doc, Y.encodeStateAsUpdate(r.server, Y.encodeStateVector(doc)), SERVER);
  const r = reloadable(() => ({
    "POST /makes": (c) => { frameId = c.body.frameId; return [201, { make: makeRow(c) }]; },
    [`POST /makes/${MAKE}/brand-kit`]: (c) => {
      // the person's layer, which the server broadcasts to the call's copy
      layer = addText(r.server, { frameId, text: "Theirs", width: 400, height: 60, y: 40 }, LOCAL);
      broadcast(r.current());
      return c.body.action === "derive"
        ? [200, { makeId: MAKE, rev: 1, spec: brandSpec, madeFrom: [], plan: [{ slot: "brand.bg", type: "swatch", hex: "#f5f2ec", label: "Background", swatchRole: "background", x: 10, y: 10, width: 300, height: 60 }], notes: [] }]
        : [200, { makeId: MAKE, spec: adSpec, madeFrom: [], plan: [], notes: [] }];
    },
  }));
  // the read after the one that showed the call the layer: the person has removed it again
  r.ctx.latest = async () => {
    if (layer && seen) { remove(r.server, [layer], LOCAL); broadcast(r.current()); layer = ""; }
    else if (layer) seen = true;
  };
  const err = await (tool === "make_brand_kit" ? H.make_brand_kit(r.ctx, { name: "Ember" } as never) : H.compose_ad(r.ctx, { presetId: "ad-square", headline: "Hi" } as never)).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(`frame ${frameId} was changed by someone else while this call waited, so this call wrote nothing more to it. Cleanup was not complete: frame ${frameId} was left on the canvas: someone else changed it while this call ran; make ${MAKE} was left behind: frame ${frameId} links it.`);
  expect(seen && !layer).toBe(true); // the cleanup read the canvas with the layer gone
  expect([getFrame(r.current(), frameId)?.makeId, frameChildren(r.current(), frameId).length]).toEqual([MAKE, 0]);
  expect(r.calls.filter((c) => c.method === "POST" && c.path.endsWith("/brand-kit")).map((c) => c.body.action)).toEqual([tool === "make_brand_kit" ? "derive" : "compose-ad"]);
});

it("make_storyboard links its first shot and makes the others on the copy reloaded while it waited for its make", async () => {
  const r = reloadable(({ reload }) => ({ "POST /makes": (c) => (reload(), [201, { make: makeRow(c) }]) }));
  const out = parse(await H.make_storyboard(r.ctx, STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId: "sb-wide", shots: [{ caption: "a" }, { caption: "b" }] }) as never));
  expect(makeFrames(r.current(), MAKE).map((f) => f.id)).toEqual(out.frameIds);
  r.clean();
});

it("render_motion links the make it made on the copy reloaded while it waited for it", async () => {
  let frameId = "";
  const done = { job: { id: JOB, makeId: MAKE, status: "done", progress: 1, error: null, createdAt: "t", updatedAt: "t" }, outputJobId: JOB, output: { url: "/m.mp4", width: 640, height: 360, bytes: 1 }, fingerprint: "abcd1234" };
  const r = reloadable(({ reload }) => ({
    "POST /makes": (c) => (reload(), [201, { make: { ...makeRow(c), makeType: "motion" } }]),
    [`GET /makes/${MAKE}/motion/render`]: () => [200, { job: null, outputJobId: null, output: null, fingerprint: "abcd1234" }],
    [`POST /makes/${MAKE}/motion/render`]: () => [202, done],
  }), (doc) => { frameId = createFrame(doc, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, AGENT); addText(doc, { frameId, text: "Headline", width: 400, height: 60, y: 40 }, AGENT); });
  const out = parse(await H.render_motion(r.ctx, MOTION_MAKER_TOOL_INPUTS.render_motion.parse({ frameId }) as never));
  expect(out).toMatchObject({ makeId: MAKE, frameId });
  expect(getFrame(r.current(), frameId)?.makeId).toBe(MAKE);
  r.clean();
});

// The make link a tool wrote before it waited went out behind a write the server refused, so the server dropped it; the
// peer reloads while the tool waits. Going on on the reloaded copy would report a make its frame does not link. A run's
// cleanup never deletes a make: it is left behind, named.
it("make_clip fails, takes back its frame and leaves its make behind, when the link it wrote never reached the server before the canvas was reloaded", async () => {
  let frameId = "";
  const r = reloadable(({ reload, lose }) => ({
    "GET /items/lib-1": () => [200, { item: imageItem }],
    "POST /makes": (c) => (frameId = c.body.frameId, lose(), [201, { make: makeRow(c) }]),
    [`PUT /makes/${MAKE}/clip`]: (c) => (reload(), [200, { make: { id: MAKE, title: "Clip", rev: 1, canvasId: "main", frameId, makeType: "clip" }, timeline: c.body.timeline, sources: {}, problems: [], job: null, output: null }]),
  }));
  await expect(H.make_clip(r.ctx, { presetId: "clip-wide", segments: [{ itemId: "lib-1", durationS: 2 }] } as never)).rejects.toThrow(`${REFUSED}. Cleanup was not complete: make ${MAKE} was left behind with no frame linking it.`);
  expect(getFrame(r.server, frameId)).toBeNull();
  expect(listFrames(r.current())).toEqual([]);
  expect(r.calls.filter((c) => c.method === "DELETE")).toEqual([]);
  expect(r.ctx.budget.maker?.nodes).toBe(0);
  r.clean();
});

it.each([
  ["make_brand_kit", (ctx: Parameters<typeof H.make_brand_kit>[0]) => H.make_brand_kit(ctx, { name: "Ember" } as never)],
  ["compose_ad", (ctx: Parameters<typeof H.compose_ad>[0]) => H.compose_ad(ctx, { presetId: "ad-square", headline: "Hi" } as never)],
] as const)("%s fails, and removes its frame, when the link it wrote never reached the server before the canvas was reloaded", async (_name, run) => {
  const r = reloadable(({ reload, lose }) => ({
    "POST /makes": (c) => (lose(), [201, { make: makeRow(c) }]),
    [`POST /makes/${MAKE}/brand-kit`]: (c) => c.body.action === "write" ? [200, { makeId: MAKE, rev: 2, outputs: [] }] : (reload(), c.body.action === "derive"
      ? [200, { makeId: MAKE, rev: 1, spec: brandSpec, madeFrom: [], plan: [{ slot: "brand.bg", type: "swatch", hex: "#f5f2ec", label: "Background", swatchRole: "background", x: 10, y: 10, width: 300, height: 60 }], notes: [] }]
      : [200, { makeId: MAKE, spec: adSpec, madeFrom: [], plan: [], notes: [] }]),
  }));
  await expect(run(r.ctx)).rejects.toThrow(`${REFUSED}. Cleanup was not complete: make ${MAKE} was left behind with no frame linking it.`);
  expect(listFrames(r.current())).toEqual([]);
  r.untouched();
});

// Tools that wait on the web API before they write take the copy current then, and check their targets there.
const fontItem = { id: "font-1", kind: "font-family", title: "Söhne", cover: null, assets: [], payload: { family: "Söhne", files: [{ label: "Regular", media: { root: "library", path: "f/s.woff2" }, style: "normal", format: "woff2", variable: false }] } };
const paletteItem = { id: "pal-1", kind: "palette", title: "Dusk", cover: null, assets: [], payload: { swatches: [{ name: "a", hex: "#101820", role: null, usage: null }, { name: "b", hex: "#F2AA4C", role: null, usage: null }] } };
const otherImage = { ...imageItem, id: "lib-2", title: "y" };
type Seeded = { frameId: string; textId: string; layerId: string };
function seedFrame(doc: Y.Doc, at: Seeded) {
  at.frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, AGENT);
  at.textId = addText(doc, { frameId: at.frameId, text: "Headline", width: 400, height: 60, y: 40 }, AGENT);
  at.layerId = addLayer(doc, { frameId: at.frameId, width: 400, height: 300, x: 0, y: 120, itemId: "lib-1", itemKind: "image", part: null, media: imageItem.payload.media as never, mediaKind: "image", item: imageItem as never, fit: "cover", role: null, name: "Photo" }, AGENT);
}
const reading = (reload: () => void, item: object): RouteFn => () => (reload(), [200, { item }]);
it.each([
  ["add_text", "font-1", fontItem, (ctx, s) => H.add_text(ctx, { frameId: s.frameId, text: "Sub", style: { fontItemId: "font-1", fontSize: 24 } }), (doc, s) => expect(frameChildren(doc, s.frameId).find((n) => n.type === "text" && n.text === "Sub")).toMatchObject({ fontFamily: "Söhne" })],
  ["add_layer", "lib-2", otherImage, (ctx, s) => H.add_layer(ctx, { frameId: s.frameId, itemId: "lib-2" }), (doc, s) => expect(frameChildren(doc, s.frameId).filter((n) => n.type === "layer").map((n) => n.itemId)).toEqual(["lib-1", "lib-2"])],
  ["add_elements", "font-1", fontItem, (ctx, s) => H.add_elements(ctx, { frameId: s.frameId, elements: [{ type: "text", text: "A", style: { fontItemId: "font-1" } }, { type: "shape", shape: "rect", x: 0, y: 0, width: 10, height: 10 }] } as never), (doc, s) => expect(frameChildren(doc, s.frameId).map((n) => n.type)).toEqual(["text", "layer", "text", "shape"])],
  ["set_style", "font-1", fontItem, (ctx, s) => H.set_style(ctx, { nodeIds: [s.textId], style: { fontItemId: "font-1" } }), (doc, s) => expect(frameChildren(doc, s.frameId).find((n) => n.id === s.textId)).toMatchObject({ fontFamily: "Söhne", fontItemId: "font-1" })],
  ["replace_image", "lib-2", otherImage, (ctx, s) => H.replace_image(ctx, { nodeId: s.layerId, itemId: "lib-2" }), (doc, s) => expect(frameChildren(doc, s.frameId).find((n) => n.id === s.layerId)).toMatchObject({ itemId: "lib-2" })],
  ["apply_palette", "pal-1", paletteItem, (ctx, s) => H.apply_palette(ctx, { frameId: s.frameId, paletteItemId: "pal-1" }), (doc, s) => expect(getFrame(doc, s.frameId)?.background).toBe("#101820")],
] as [string, string, object, (ctx: Parameters<typeof H.add_text>[0], s: Seeded) => Promise<unknown>, (doc: Y.Doc, s: Seeded) => void][])("%s writes to the copy reloaded while it read its item", async (_name, itemId, item, run, check) => {
  const s: Seeded = { frameId: "", textId: "", layerId: "" };
  const r = reloadable(({ reload }) => ({ [`GET /items/${itemId}`]: reading(reload, item) }), (doc) => seedFrame(doc, s));
  await run(r.ctx, s);
  check(r.current(), s);
  check(r.server, s); // confirmed, so on the server
  r.clean();
});

it("build_site links its frame on the copy reloaded while the site was built", async () => {
  const r = reloadable(({ reload }) => ({
    "POST /makes": (c) => [201, { make: siteMake(c.body.frameId) }],
    [`POST /makes/${MAKE_D}/site/build`]: () => (reload(), [200, { state: siteState({ rev: 1 }), version: siteVersion(1) }]),
  }));
  const out = parse(await H.build_site(r.ctx, { title: "Drop", pages: [{ path: "index", title: "Home", sections: [{ html: "<section><h1>Hi</h1></section>" }] }] } as never));
  expect(out).toMatchObject({ makeId: MAKE_D, frameCreated: true });
  expect(getFrame(r.current(), out.frameId)?.makeId).toBe(MAKE_D);
  expect(getFrame(r.server, out.frameId)?.makeId).toBe(MAKE_D);
  r.clean();
});

it("duplicate_site places its copy on the copy of the canvas reloaded while the site was copied", async () => {
  const COPY_FRAME = "0190a0a0-0000-7000-8000-000000000001";
  let frame = "";
  const r = reloadable(({ reload }) => ({
    [`GET /makes/${MAKE_D}/site`]: () => [200, siteState({ rev: 3, frameId: frame })],
    [`POST /makes/${MAKE_D}/site/duplicate`]: () => (reload(), [201, { state: siteState({ rev: 1, frameId: COPY_FRAME, makeId: MAKE }), version: siteVersion(1), sourceRev: 3 }]),
  }), (doc) => { frame = makeSiteFrame(doc, MAKE_D, "Studio home", AGENT).frame; });
  const out = parse(await H.duplicate_site(r.ctx, { frameId: frame }));
  expect(out).toMatchObject({ frameId: COPY_FRAME, makeId: MAKE });
  expect(getFrame(r.current(), COPY_FRAME)?.makeId).toBe(MAKE);
  expect(getFrame(r.server, COPY_FRAME)?.makeId).toBe(MAKE);
  r.clean();
});

// A frame a tool works on can be linked to another make while the tool waits: by a person or another call, on this copy
// or on the server behind a reload. The tool stops there and leaves that frame as it is: it never writes over the other
// link, never adds to that frame, and never reports its own make as the frame's.
const OTHER = "m_" + "9".repeat(32);
const changed = (frameId: string) => `frame ${frameId} links make ${OTHER} now: it changed while this call waited, so this call stopped and left the frame as it is`;
const deletes = (calls: ApiCall[]) => calls.filter((c) => c.method === "DELETE").map((c) => c.path);
const linkedNote = (frameId: string) => `frame ${frameId} was left on the canvas: it links make ${OTHER} now`;
it.each(["on this copy", "on the server, and the copy was reloaded", "on the server unseen, so the server refused the poster"] as const)("make_clip stops, and leaves the frame, when it was linked to another make %s while the timeline was saved", async (where) => {
  let frameId = "";
  const r = reloadable(({ reload, lose }) => ({
    "GET /items/lib-1": () => [200, { item: imageItem }],
    "POST /makes": (c) => (frameId = c.body.frameId, [201, { make: makeRow(c) }]),
    [`PUT /makes/${MAKE}/clip`]: (c) => {
      if (where === "on this copy") setFrameMake(r.current(), frameId, OTHER, "local-user");
      else if (where === "on the server, and the copy was reloaded") { setFrameMake(r.server, frameId, OTHER, "local-user"); reload(); }
      // the call's copy never hears of it, so its check passes; the server refuses the poster that rested on that check
      else { setFrameMake(r.server, frameId, OTHER, "local-user"); lose(); }
      return [200, { make: { id: MAKE, title: "Clip", rev: 1, canvasId: "main", frameId, makeType: "clip" }, timeline: c.body.timeline, sources: {}, problems: [], job: null, output: null }];
    },
  }), undefined, { reloadAfterRefusal: true });
  const err = await H.make_clip(r.ctx, { presetId: "clip-wide", segments: [{ itemId: "lib-1", durationS: 2 }] } as never).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(`${changed(frameId)}. Cleanup was not complete: ${linkedNote(frameId)}; make ${MAKE} was left behind with no frame linking it.`);
  for (const doc of [r.current(), r.server]) {
    expect(getFrame(doc, frameId)?.makeId).toBe(OTHER);
    expect(frameChildren(doc, frameId)).toEqual([]); // no poster on the other make's frame
  }
  expect(deletes(r.calls)).toEqual([]); // its own make, which no frame links, is left behind
  expect(r.ctx.budget.maker?.nodes).toBe(2); // the frame stays on the canvas
});

it("render_motion stops, and leaves the frame, when it was linked to another make while the call read its own", async () => {
  let frameId = "";
  const make = () => ({ id: MAKE, canvasId: "main", frameId, makeType: "motion", title: "Promo", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });
  const r = reloadable(({ reload }) => ({
    [`GET /makes/${MAKE}`]: () => { setFrameMake(r.server, frameId, OTHER, "local-user"); reload(); return [200, { make: make() }]; },
  }), (doc) => { frameId = createFrame(doc, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, AGENT); setFrameMake(doc, frameId, MAKE, AGENT); addText(doc, { frameId, text: "Headline", width: 400, height: 60, y: 40 }, AGENT); });
  const err = await H.render_motion(r.ctx, MOTION_MAKER_TOOL_INPUTS.render_motion.parse({ frameId }) as never).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(changed(frameId));
  for (const doc of [r.current(), r.server]) expect(getFrame(doc, frameId)?.makeId).toBe(OTHER);
  expect(r.calls.some((c) => c.path.includes("/motion/render"))).toBe(false);
  expect(r.ctx.budget.maker?.renders ?? 0).toBe(0);
});

it.each([
  ["make_app_screens", (ctx: Parameters<typeof H.make_clip>[0]) => H.make_app_screens(ctx, APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A" }, { name: "B" }] }) as never)],
  ["make_brand_kit", (ctx: Parameters<typeof H.make_clip>[0]) => H.make_brand_kit(ctx, { name: "Ember" } as never)],
  ["compose_ad", (ctx: Parameters<typeof H.make_clip>[0]) => H.compose_ad(ctx, { presetId: "ad-square", headline: "Hi" } as never)],
  ["make_storyboard", (ctx: Parameters<typeof H.make_clip>[0]) => H.make_storyboard(ctx, STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId: "sb-wide", shots: [{ caption: "a" }, { caption: "b" }] }) as never)],
] as const)("%s stops, and leaves its new frame, when it was linked to another make while the call waited for its own", async (name, run) => {
  let frameId = "";
  const r = reloadable(() => ({
    "POST /makes": (c) => { frameId = c.body.frameId; setFrameMake(r.current(), frameId, OTHER, "local-user"); return [201, { make: makeRow(c) }]; },
  }));
  const err = await run(r.ctx).then(() => null, (e: Error) => e);
  expect(err?.message).toMatch(new RegExp(`^${changed(frameId)}`));
  for (const doc of [r.current(), r.server]) {
    expect(listFrames(doc).map((f) => [f.id, f.makeId])).toEqual([[frameId, OTHER]]); // only that frame, as it is
    expect(frameChildren(doc, frameId)).toEqual([]);
  }
  if (name !== "make_storyboard") expect(err?.message).toMatch(new RegExp(`Cleanup was not complete: ${linkedNote(frameId)}; make ${MAKE} was left behind with no frame linking it\\.$`));
  expect(deletes(r.calls)).toEqual([]);
});

// The brand tools take their frame back when they fail. When the sync server refuses that removal (the frame changed
// first), the frame and its link stay on the canvas, and the tool says so.
it.each([
  ["make_brand_kit", (ctx: Parameters<typeof H.make_brand_kit>[0]) => H.make_brand_kit(ctx, { name: "Ember" } as never)],
  ["compose_ad", (ctx: Parameters<typeof H.compose_ad>[0]) => H.compose_ad(ctx, { presetId: "ad-square", headline: "Hi" } as never)],
] as const)("%s says its frame still links the make it left behind when the sync server refused taking the frame back", async (_name, run) => {
  let frameId = "";
  const r = reloadable(({ lose }) => ({
    "POST /makes": (c) => (frameId = c.body.frameId, [201, { make: makeRow(c) }]),
    [`POST /makes/${MAKE}/brand-kit`]: () => (lose(), [400, { error: "lib-1 is not a font-family item" }]),
  }), undefined, { reloadAfterRefusal: true });
  const err = await run(r.ctx).then(() => null, (e: Error) => e);
  expect(err?.message).toMatch(/lib-1 is not a font-family item/);
  expect(err?.message).toMatch(new RegExp(`Cleanup was not complete: frame ${frameId} was left on the canvas: the sync server refused its removal; make ${MAKE} was left behind: frame ${frameId} links it\\.$`));
  for (const doc of [r.current(), r.server]) expect(getFrame(doc, frameId)?.makeId).toBe(MAKE);
});

// A failed maker call takes its frames back and leaves its make behind, never deleting it: a frame it could not take
// back (a person locked it while the call waited) stays, and the call names it, the make, and what links the make.
it("make_app_screens stops, and leaves the screen, when a person links its first screen to another make right after the call checked it: the server refuses the screens", async () => {
  let first = "";
  const r = reloadable(({ lose }) => ({
    // the first screen is on the server; a person links it to another make there, and this call's copy never hears of it
    "POST /makes": (c) => (first = c.body.frameId, setFrameMake(r.server, first, OTHER, "local-user"), lose(), [201, { make: makeRow(c) }]),
  }), undefined, { reloadAfterRefusal: true });
  const err = await H.make_app_screens(r.ctx, APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A" }, { name: "B" }] }) as never).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(`${changed(first)}. Cleanup was not complete: ${linkedNote(first)}; make ${MAKE} was left behind with no frame linking it.`);
  for (const doc of [r.current(), r.server]) {
    expect(getFrame(doc, first)?.makeId).toBe(OTHER);
    expect(makeFrames(doc, MAKE)).toEqual([]);
  }
  expect(deletes(r.calls)).toEqual([]); // its own make, which no screen links, is left behind
});

it("make_clip leaves its make and the frame behind, and says so, when its timeline is refused after a person locked its frame", async () => {
  let frameId = "";
  const r = reloadable(() => ({
    "GET /items/lib-1": () => [200, { item: imageItem }],
    "POST /makes": (c) => (frameId = c.body.frameId, [201, { make: makeRow(c) }]),
    [`PUT /makes/${MAKE}/clip`]: () => (setLocked(r.current(), [frameId], true, "local-user"), [409, { error: "the clip changed since rev 0" }]),
  }));
  const err = await H.make_clip(r.ctx, { presetId: "clip-wide", segments: [{ itemId: "lib-1", durationS: 2 }] } as never).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(`the clip changed since rev 0. Cleanup was not complete: frame ${frameId} was left on the canvas: it or a layer in it is locked; make ${MAKE} was left behind: frame ${frameId} links it.`);
  expect(deletes(r.calls)).toEqual([]);
  for (const doc of [r.current(), r.server]) expect(getFrame(doc, frameId)).toMatchObject({ makeId: MAKE, locked: true });
  expect(r.ctx.budget.maker?.nodes).toBe(2); // the frame stays on the canvas
});

it("make_app_screens leaves its make and screens behind, and says so, when its screens were not confirmed and a person locked them meanwhile", async () => {
  const r = reloadable(() => ({ "POST /makes": (c) => [201, { make: makeRow(c) }] }));
  const flush = r.ctx.flush!, screens = () => makeFrames(r.current(), MAKE).map((f) => f.id);
  let once = true;
  r.ctx.flush = async (written) => {
    if (once && screens().length === 2) { once = false; setLocked(r.current(), screens(), true, "local-user"); throw new ToolError("the sync server did not confirm the write"); }
    return flush(written);
  };
  const err = await H.make_app_screens(r.ctx, APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A" }, { name: "B" }] }) as never).then(() => null, (e: Error) => e);
  expect(screens()).toHaveLength(2);
  expect(err?.message).toBe(`the sync server did not confirm the write. Cleanup was not complete: ${screens().map((id) => `frame ${id} was left on the canvas: it or a layer in it is locked`).join("; ")}; make ${MAKE} was left behind: frames ${screens().join(", ")} link it.`);
  expect(deletes(r.calls)).toEqual([]);
  expect(makeFrames(r.server, MAKE)).toHaveLength(2);
});

// POST /makes answers 200 with the make a frame already has, and 201 only for a make it made: a failed maker call
// deletes no make; it names one its own request made as left behind, and one it found as kept.
it.each([[201, true], [200, false]] as const)("make_clip whose timeline is refused names its make as left behind only when POST /makes made it (answered %i)", async (status, made) => {
  let frameId = "";
  const r = reloadable(() => ({
    "GET /items/lib-1": () => [200, { item: imageItem }],
    "POST /makes": (c) => (frameId = c.body.frameId, [status, { make: makeRow(c) }]),
    [`PUT /makes/${MAKE}/clip`]: () => [409, { error: "the clip changed since rev 0" }],
  }));
  const err = await H.make_clip(r.ctx, { presetId: "clip-wide", segments: [{ itemId: "lib-1", durationS: 2 }] } as never).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(`the clip changed since rev 0. Cleanup was not complete: make ${MAKE} was ${made ? "left behind with no frame linking it" : "kept: it was there before this call"}.`);
  expect(deletes(r.calls)).toEqual([]);
  expect(getFrame(r.current(), frameId)).toBeNull(); // the frame the call made is taken back either way
});

it.each([[201, true], [200, false]] as const)("make_app_screens that fails after POST /makes names the make as left behind only when that request made it (answered %i)", async (status, made) => {
  const r = reloadable(() => ({ "POST /makes": (c) => [status, { make: makeRow(c) }] }));
  const flush = r.ctx.flush!;
  let once = true;
  r.ctx.flush = async (written) => {
    if (once && makeFrames(r.current(), MAKE).length === 2) { once = false; throw new ToolError("the sync server did not confirm the write"); }
    return flush(written);
  };
  const err = await H.make_app_screens(r.ctx, APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A" }, { name: "B" }] }) as never).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(`the sync server did not confirm the write. Cleanup was not complete: make ${MAKE} was ${made ? "left behind with no frame linking it" : "kept: it was there before this call"}.`);
  expect(deletes(r.calls)).toEqual([]);
  expect(makeFrames(r.current(), MAKE)).toEqual([]); // the screens the call made are taken back either way
});

it("make_clip leaves its make behind, and says so, when the sync server does not confirm the cleanup", async () => {
  let frameId = "";
  const r = reloadable(() => ({
    "GET /items/lib-1": () => [200, { item: imageItem }],
    "POST /makes": (c) => (frameId = c.body.frameId, [201, { make: makeRow(c) }]),
    [`PUT /makes/${MAKE}/clip`]: () => { r.ctx.flush = async () => { throw new ToolError("the sync server did not confirm the write"); }; return [500, { error: "the timeline could not be saved" }]; },
  }));
  const err = await H.make_clip(r.ctx, { presetId: "clip-wide", segments: [{ itemId: "lib-1", durationS: 2 }] } as never).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(`the timeline could not be saved. Cleanup was not complete: frame ${frameId} may still be on the canvas: the sync server did not confirm its removal; make ${MAKE} was left behind: the sync server did not confirm the cleanup, so a frame may still link it.`);
  expect(getFrame(r.current(), frameId)).toBeNull(); // taken back on this copy, never confirmed
  expect(deletes(r.calls)).toEqual([]);
  expect(r.ctx.budget.maker?.nodes).toBe(2);
});

it.each([
  ["make_brand_kit", (ctx: Parameters<typeof H.make_brand_kit>[0]) => H.make_brand_kit(ctx, { name: "Ember" } as never)],
  ["compose_ad", (ctx: Parameters<typeof H.compose_ad>[0]) => H.compose_ad(ctx, { presetId: "ad-square", headline: "Hi" } as never)],
] as const)("%s says no frame links the make it left behind when a person deleted its frame while it waited", async (_name, run) => {
  let frameId = "";
  const r = reloadable(() => ({
    "POST /makes": (c) => (frameId = c.body.frameId, [201, { make: makeRow(c) }]),
    [`POST /makes/${MAKE}/brand-kit`]: () => (remove(r.current(), [frameId], "local-user"), [400, { error: "lib-1 is not a font-family item" }]),
  }));
  const err = await run(r.ctx).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(`lib-1 is not a font-family item. Cleanup was not complete: make ${MAKE} was left behind with no frame linking it.`);
  for (const doc of [r.current(), r.server]) expect(getFrame(doc, frameId)).toBeNull();
});

it.each([
  ["make_brand_kit", (ctx: Parameters<typeof H.make_brand_kit>[0]) => H.make_brand_kit(ctx, { name: "Ember" } as never)],
  ["compose_ad", (ctx: Parameters<typeof H.compose_ad>[0]) => H.compose_ad(ctx, { presetId: "ad-square", headline: "Hi" } as never)],
] as const)("%s names the other frame that links the make it left behind, after taking back its own", async (_name, run) => {
  let frameId = "", other = "";
  const r = reloadable(({ reload }) => ({
    "POST /makes": (c) => (frameId = c.body.frameId, [201, { make: makeRow(c) }]),
    [`POST /makes/${MAKE}/brand-kit`]: () => {
      // a person links a second frame of theirs to the same make while the call waits
      other = createFrame(r.server, { makeType: "ad", presetId: "ad-square", x: 2000, y: 0, name: "Theirs" }, "local-user");
      setFrameMake(r.server, other, MAKE, "local-user");
      reload();
      return [400, { error: "lib-1 is not a font-family item" }];
    },
  }));
  const err = await run(r.ctx).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(`lib-1 is not a font-family item. Cleanup was not complete: make ${MAKE} was left behind: frame ${other} links it.`);
  for (const doc of [r.current(), r.server]) {
    expect(getFrame(doc, frameId)).toBeNull(); // its own frame, taken back
    expect(getFrame(doc, other)?.makeId).toBe(MAKE); // theirs, left as it is
  }
  expect(r.calls.filter((c) => c.method === "DELETE")).toEqual([]);
});

// POST /makes answers 200 with the make a frame already has. For a frame the call has just made, that is a make someone
// else made for it meanwhile: the call writes nothing to it unless it is still a fresh draft of that frame, and never
// reports it as its own.
it.each([
  ["make_clip", (ctx: Parameters<typeof H.make_clip>[0]) => H.make_clip(ctx, { presetId: "clip-wide", segments: [{ itemId: "lib-1", durationS: 2 }] } as never)],
  ["make_app_screens", (ctx: Parameters<typeof H.make_clip>[0]) => H.make_app_screens(ctx, APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A" }, { name: "B" }] }) as never)],
  ["make_brand_kit", (ctx: Parameters<typeof H.make_clip>[0]) => H.make_brand_kit(ctx, { name: "Ember" } as never)],
  ["compose_ad", (ctx: Parameters<typeof H.make_clip>[0]) => H.compose_ad(ctx, { presetId: "ad-square", headline: "Hi" } as never)],
] as const)("%s writes nothing to a make someone else made and edited for its new frame meanwhile (POST /makes answers 200 with rev 3)", async (_name, run) => {
  let frameId = "";
  const r = reloadable(() => ({
    "GET /items/lib-1": () => [200, { item: imageItem }],
    "POST /makes": (c) => (frameId = c.body.frameId, [200, { make: { ...makeRow(c), rev: 3 } }]),
  }));
  const err = await run(r.ctx).then(() => null, (e: Error) => e);
  expect(err?.message).toBe(`frame ${frameId} has make ${MAKE} already, made by someone else and changed since (rev 3), so this call left it as it is. Cleanup was not complete: make ${MAKE} was kept: it was there before this call.`);
  expect(r.calls.filter((c) => !(c.method === "GET" || (c.method === "POST" && c.path === "/makes")))).toEqual([]); // no PUT, no kit, no delete
  for (const doc of [r.current(), r.server]) expect(makeFrames(doc, MAKE)).toEqual([]); // no frame was linked to it
});

it("make_clip goes on with a make another call made for its new frame meanwhile when that make is still a fresh draft of the frame", async () => {
  let frameId = "";
  const r = reloadable(() => ({
    "GET /items/lib-1": () => [200, { item: imageItem }],
    "POST /makes": (c) => (frameId = c.body.frameId, [200, { make: makeRow(c) }]),
    [`PUT /makes/${MAKE}/clip`]: (c) => [200, { make: { id: MAKE, title: "Clip", rev: 1, canvasId: "main", frameId, makeType: "clip" }, timeline: c.body.timeline, sources: {}, problems: [], job: null, output: null }],
  }));
  expect(parse(await H.make_clip(r.ctx, { presetId: "clip-wide", segments: [{ itemId: "lib-1", durationS: 2 }] } as never))).toMatchObject({ makeId: MAKE, frameId });
  expect(r.calls.find((c) => c.method === "PUT")?.body.rev).toBe(0);
});

// A failed maker call takes back only what is still as it made it: a frame someone else changed while the call ran (a
// person moved it, here on the server, so the call's copy is reloaded) stays where they put it, and the call says so.
it.each([
  ["make_clip", (ctx: Parameters<typeof H.make_clip>[0]) => H.make_clip(ctx, { presetId: "clip-wide", segments: [{ itemId: "lib-1", durationS: 2 }] } as never)],
  ["make_app_screens", (ctx: Parameters<typeof H.make_clip>[0]) => H.make_app_screens(ctx, APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A" }] }) as never)],
  ["make_brand_kit", (ctx: Parameters<typeof H.make_clip>[0]) => H.make_brand_kit(ctx, { name: "Ember" } as never)],
  ["compose_ad", (ctx: Parameters<typeof H.make_clip>[0]) => H.compose_ad(ctx, { presetId: "ad-square", headline: "Hi" } as never)],
  ["make_storyboard", (ctx: Parameters<typeof H.make_clip>[0]) => H.make_storyboard(ctx, STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId: "sb-wide", shots: [{ caption: "a" }] }) as never)],
  ["build_site", (ctx: Parameters<typeof H.make_clip>[0]) => H.build_site(ctx, { title: "Drop", pages: [{ path: "index", title: "Home", sections: [{ html: "<section><h1>Hi</h1></section>" }] }] } as never)],
] as const)("%s leaves the frame it made where a person moved it while the call ran, and says so", async (_name, run) => {
  let frameId = "", x0 = 0;
  const r = reloadable(({ reload }) => ({
    "GET /items/lib-1": () => [200, { item: imageItem }],
    "POST /makes": (c) => {
      frameId = c.body.frameId; x0 = getFrame(r.server, frameId)!.left;
      moveBy(r.server, [frameId], 250, 0, "local-user");
      reload();
      return [500, { error: "the make could not be recorded" }];
    },
  }));
  const err = await run(r.ctx).then(() => null, (e: Error) => e);
  expect(err?.message).toMatch(/^the make could not be recorded\. Cleanup was not complete: /);
  expect(err?.message).toContain(`frame ${frameId} was left on the canvas: someone else changed it while this call ran`);
  for (const doc of [r.current(), r.server]) expect(getFrame(doc, frameId)?.left).toBe(x0 + 250);
  expect(r.calls.filter((c) => c.method === "DELETE")).toEqual([]);
});
