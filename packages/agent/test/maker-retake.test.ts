import { addText, createFrame, getFrame, listFrames, makeFrames } from "@stash/doc";
import { APP_MAKER_TOOL_INPUTS, MOTION_MAKER_TOOL_INPUTS, STORYBOARD_MAKER_TOOL_INPUTS } from "@stash/schema";
import { beforeEach, expect, it } from "vitest";
import * as Y from "yjs";
import { motionRenderWait } from "../src/maker/motion";
import { TOOL_HANDLERS as H } from "../src/tools";
import { makeTestCtx, parseUntrusted as parse, type ApiCall, type RouteFn } from "./helpers";

// A maker tool that made a frame and then waits on the web API can outlast this run's copy of the canvas: another
// call's refused write makes the peer reload it from the sync server. The tool's later writes go to the reloaded copy,
// which holds its frame, and the copy it confirms is that one: a write to the dropped copy never reaches the canvas.

const MAKE = "m_" + "e".repeat(32), JOB = "r_" + "f".repeat(32), AGENT = "agent:chat" as const;
const makeRow = (c: ApiCall) => ({ id: MAKE, canvasId: "main", frameId: c.body.frameId, makeType: c.body.makeType, title: c.body.title, status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });
const imageItem = { id: "lib-1", kind: "image", title: "x", cover: { media: { root: "library", path: "media/a.jpg" }, width: 800, height: 600 }, payload: { media: { root: "library", path: "media/a.jpg" }, width: 800, height: 600 } };
const brandSpec = { name: "Ember", palette: [{ name: "Background", hex: "#f5f2ec", role: "background" }, { name: "Text", hex: "#111111", role: "text" }], typefaces: [{ role: "display", family: "Geist", fontItemId: null, weights: [700] }], baseSize: 16, scaleRatio: 1.25, radius: 12, assets: [], voice: [], sourceItemIds: [] };
const adSpec = { templateId: "overlay", headline: "Hi", colors: { background: "#111111", text: "#fdfdfd", accent: "#ff5500", onAccent: "#111111" }, font: { family: "Geist", fontItemId: null } };

/**
 * A tool context whose canvas copy the test reloads, as the peer does: `reload` swaps in a fresh copy of what the
 * server holds (here, everything written so far) and keeps the dropped one, so the test can see nothing more lands there.
 */
function reloadable(routes: (reload: () => void) => Record<string, RouteFn>, seed?: (doc: Y.Doc) => void) {
  let current = new Y.Doc(), dropped: Y.Doc | null = null, droppedAt: Uint8Array | null = null;
  seed?.(current);
  const flushed: Y.Doc[] = [];
  const reload = () => {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(current));
    dropped = current; droppedAt = Y.encodeStateAsUpdate(current); current = copy;
  };
  const { ctx, calls } = makeTestCtx({ routes: routes(reload), ready: async () => {} });
  Object.defineProperty(ctx, "canvas", { get: () => current });
  ctx.flush = async (written) => { flushed.push(written ?? current); };
  return {
    ctx, calls, current: () => current,
    /** Whether the tool wrote nothing to the dropped copy after the reload, and confirmed only the current copy. */
    clean: () => {
      expect(dropped).not.toBeNull();
      expect(Y.encodeStateAsUpdate(dropped!)).toEqual(droppedAt);
      expect(flushed.length).toBeGreaterThan(0);
      for (const d of flushed) expect(d).toBe(current);
    },
  };
}

beforeEach(() => { motionRenderWait.pollMs = 5; motionRenderWait.maxMs = 2_000; });

it("make_clip links its frame and lays its poster on the copy reloaded while it waited for its make", async () => {
  let frameId = "";
  const r = reloadable((reload) => ({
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
  const r = reloadable((reload) => ({ "POST /makes": (c) => (reload(), [201, { make: makeRow(c) }]) }));
  const out = parse(await H.make_app_screens(r.ctx, APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A" }, { name: "B" }] }) as never));
  expect(makeFrames(r.current(), MAKE).map((f) => f.id)).toEqual(out.frameIds);
  r.clean();
});

it.each(["its make", "its brand kit"] as const)("make_brand_kit writes to the copy reloaded while it waited for %s", async (when) => {
  const r = reloadable((reload) => ({
    "POST /makes": (c) => (when === "its make" && reload(), [201, { make: makeRow(c) }]),
    [`POST /makes/${MAKE}/brand-kit`]: (c) => (c.body.action === "derive" ? (when === "its brand kit" && reload(), [200, { makeId: MAKE, rev: 1, spec: brandSpec, madeFrom: [], plan: [{ slot: "brand.bg", type: "swatch", hex: "#f5f2ec", label: "Background", swatchRole: "background", x: 10, y: 10, width: 300, height: 60 }], notes: [] }]) : [200, { makeId: MAKE, rev: 2, outputs: [] }]),
  }));
  const out = parse(await H.make_brand_kit(r.ctx, { name: "Ember" } as never));
  expect(getFrame(r.current(), out.frameId)?.makeId).toBe(MAKE);
  expect(out.nodes).toBe(1);
  r.clean();
});

it("compose_ad links its frame on the copy reloaded while it waited for its make", async () => {
  const r = reloadable((reload) => ({
    "POST /makes": (c) => (reload(), [201, { make: makeRow(c) }]),
    [`POST /makes/${MAKE}/brand-kit`]: () => [200, { makeId: MAKE, spec: adSpec, madeFrom: [], plan: [], notes: [] }],
  }));
  const out = parse(await H.compose_ad(r.ctx, { presetId: "ad-square", headline: "Hi" } as never));
  expect(getFrame(r.current(), out.frameId)?.makeId).toBe(MAKE);
  r.clean();
});

it("make_storyboard links its first shot and makes the others on the copy reloaded while it waited for its make", async () => {
  const r = reloadable((reload) => ({ "POST /makes": (c) => (reload(), [201, { make: makeRow(c) }]) }));
  const out = parse(await H.make_storyboard(r.ctx, STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId: "sb-wide", shots: [{ caption: "a" }, { caption: "b" }] }) as never));
  expect(makeFrames(r.current(), MAKE).map((f) => f.id)).toEqual(out.frameIds);
  r.clean();
});

it("render_motion links the make it made on the copy reloaded while it waited for it", async () => {
  let frameId = "";
  const done = { job: { id: JOB, makeId: MAKE, status: "done", progress: 1, error: null, createdAt: "t", updatedAt: "t" }, outputJobId: JOB, output: { url: "/m.mp4", width: 640, height: 360, bytes: 1 }, fingerprint: "abcd1234" };
  const r = reloadable((reload) => ({
    "POST /makes": (c) => (reload(), [201, { make: { ...makeRow(c), makeType: "motion" } }]),
    [`GET /makes/${MAKE}/motion/render`]: () => [200, { job: null, outputJobId: null, output: null, fingerprint: "abcd1234" }],
    [`POST /makes/${MAKE}/motion/render`]: () => [202, done],
  }), (doc) => { frameId = createFrame(doc, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, AGENT); addText(doc, { frameId, text: "Headline", width: 400, height: 60, y: 40 }, AGENT); });
  const out = parse(await H.render_motion(r.ctx, MOTION_MAKER_TOOL_INPUTS.render_motion.parse({ frameId }) as never));
  expect(out).toMatchObject({ makeId: MAKE, frameId });
  expect(getFrame(r.current(), frameId)?.makeId).toBe(MAKE);
  r.clean();
});
