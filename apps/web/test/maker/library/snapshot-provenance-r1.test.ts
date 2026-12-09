// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Verify R1: the storyboard contact sheet, the app flow sheet and a motion poster are drawn from one held read of
 * their input, and their provenance is that read's. The canvas is a real in-memory Y.Doc; the fake browser loads the
 * export page from the real route at the URL the exporter built. Around that load the test edits the canvas (text and,
 * for sheets, the make's title) and then puts it back: an edit then an undo during the capture. Before the fix the
 * pages read the live canvas and make, so the edit reached the captured page while the before and after reads (and
 * so the recorded provenance) still matched.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { addText, createCanvasDoc, createFrame, LOCAL, setAnim, setFrameMake, setText } from "@stash/doc";
import { MakeResponseSchema, type Make, type MakeOutput, type MediaRef } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-r1-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  return { ...real, withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => fn(docs.get(name.replace(/^workspace:personal:project:/,""))!) };
});

/** What the fake browser does around each page load: the edit before, the undo after. */
const around = { edit: () => undefined as void, undo: () => undefined as void };
const pages: string[] = [];
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
vi.mock("@stash/maker/export", async (orig) => {
  const real = await orig<typeof import("@stash/maker/export")>();
  return {
    ...real,
    renderPage: async (req: { url: string }) => {
      around.edit();
      pages.push(await load(req.url));
      around.undo();
      return { bytes: PNG, contentType: "image/png", blocked: [] };
    },
  };
});

const { getStore, MakeStore } = await import("@stash/data");
const { readFrame, readMakeFrames } = await import("@/library/server/export/frame-source");
const { sheetProvenance } = await import("@/library/server/export/sheet-provenance");
const { motionFingerprint } = await import("@/maker/motion/fingerprint");
const { heldCount } = await import("@/maker/motion/server/snapshots");
const makesRoute = await import("@/app/api/makes/route");
const exportRoute = await import("@/app/api/makes/[makeId]/export/route");
const sheetRoute = await import("@/app/api/makes/[makeId]/storyboard/sheet/route");
const flowRoute = await import("@/app/api/makes/[makeId]/app/flow-sheet/route");
const framePage = await import("@/app/export/frame/[canvasId]/[nodeId]/route");
const sheetPage = await import("@/app/export/storyboard/[canvasId]/[makeId]/route");
const flowPage = await import("@/app/export/app-flow/[canvasId]/[makeId]/route");

async function load(url: string): Promise<string> {
  const u = new URL(url);
  const [, , kind, canvasId, id] = u.pathname.split("/") as [string, string, string, string, string];
  const res =
    kind === "frame"
      ? await framePage.GET(new Request(url), { params: Promise.resolve({ canvasId, nodeId: id }) })
      : await (kind === "storyboard" ? sheetPage : flowPage).GET(new Request(url), { params: Promise.resolve({ canvasId, makeId: id }) });
  return res.status === 200 ? await res.text() : `HTTP ${res.status}`;
}

const base = "http://127.0.0.1:5342";
const post = (path: string, body: unknown) => new Request(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const mctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
const doc = createCanvasDoc();
fixtureScope("cv");
docs.set("cv", doc);
const ms = () => new MakeStore(getStore(fixtureScope()));

async function makeFor(frameId: string, makeType: Make["makeType"], title: string): Promise<Make> {
  return MakeResponseSchema.parse(await (await makesRoute.POST(post("/api/makes", { canvasId: "cv", frameId, makeType, title }))).json()).make;
}

/** Edit the text and the make's title before the page loads; put both back after it. */
function editThenUndo(textId: string, makeId: string, text: string, title: string) {
  around.edit = () => {
    setText(doc, textId, "EDITED DURING CAPTURE", LOCAL);
    ms().update(makeId, { title: "Renamed during capture" });
  };
  around.undo = () => {
    setText(doc, textId, text, LOCAL);
    ms().update(makeId, { title });
  };
}

afterAll(() => {
  around.edit = around.undo = () => undefined;
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("R1: every capture draws one held read, and records that read's provenance", () => {
  it("storyboard contact sheet: an edit then undo during the capture never reaches the sheet; provenance is the snapshot's", async () => {
    const shot1 = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0 }, LOCAL);
    const text = addText(doc, { frameId: shot1, text: "Open on the street", width: 800, height: 80 }, LOCAL);
    const make = await makeFor(shot1, "storyboard", "Street board");
    setFrameMake(doc, shot1, make.id, LOCAL);
    createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 2200, y: 0, makeId: make.id, page: 1 }, LOCAL);
    const expected = sheetProvenance(await readMakeFrames("cv", make.id));
    editThenUndo(text, make.id, "Open on the street", "Street board");
    pages.length = 0;
    const res = await sheetRoute.POST(post(`/api/makes/${make.id}/storyboard/sheet`, { format: "png" }), mctx(make.id));
    expect(res.status).toBe(201);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("Open on the street");
    expect(pages[0]).toContain("Street board");
    expect(pages[0]).not.toContain("EDITED DURING CAPTURE");
    expect(pages[0]).not.toContain("Renamed during capture");
    const out = ((await res.json()) as { output: MakeOutput }).output;
    expect(out.provenance).toEqual(expected);
    expect(heldCount()).toBe(0);
  });

  it("app flow sheet: an edit then undo during the capture never reaches the sheet; provenance is the snapshot's", async () => {
    const s1 = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 4000 }, LOCAL);
    const text = addText(doc, { frameId: s1, text: "Welcome back", width: 300, height: 60 }, LOCAL);
    const make = await makeFor(s1, "app-screen", "Onboarding");
    setFrameMake(doc, s1, make.id, LOCAL);
    createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 800, y: 4000, makeId: make.id, page: 1, name: "Home" }, LOCAL);
    const expected = sheetProvenance(await readMakeFrames("cv", make.id));
    editThenUndo(text, make.id, "Welcome back", "Onboarding");
    pages.length = 0;
    const res = await flowRoute.POST(post(`/api/makes/${make.id}/app/flow-sheet`, { format: "png" }), mctx(make.id));
    expect(res.status).toBe(201);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("Welcome back");
    expect(pages[0]).toContain("Onboarding");
    expect(pages[0]).not.toContain("EDITED DURING CAPTURE");
    expect(pages[0]).not.toContain("Renamed during capture");
    expect(((await res.json()) as { output: MakeOutput }).output.provenance).toEqual(expected);
    expect(heldCount()).toBe(0);
  });

  it("motion still/poster: an edit then undo during the capture never reaches it; its fingerprint is the snapshot's", async () => {
    const frame = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 9000 }, LOCAL);
    const text = addText(doc, { frameId: frame, text: "Hello", width: 400, height: 80 }, LOCAL);
    setAnim(doc, text, [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], LOCAL);
    const make = await makeFor(frame, "motion", "Promo");
    const snap = (await readFrame("cv", frame))!;
    editThenUndo(text, make.id, "Hello", "Promo");
    pages.length = 0;
    const res = await exportRoute.POST(post(`/api/makes/${make.id}/export`, { format: "png", t: 0.5 }), mctx(make.id));
    expect(res.status).toBe(201);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("Hello");
    expect(pages[0]).not.toContain("EDITED DURING CAPTURE");
    const body = (await res.json()) as { make: Make; output: MakeOutput };
    const poster = (body.make.spec as { motion: { poster: { path: string; fingerprint: string } } }).motion.poster;
    expect(poster.fingerprint).toBe(motionFingerprint(snap.frame, snap.children));
    expect(heldCount()).toBe(0);
  });

  it("Save to Made of a motion make takes the poster grabbed from the verified MP4 over a separate still", async () => {
    around.edit = around.undo = () => undefined;
    const frame = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 12000 }, LOCAL);
    const text = addText(doc, { frameId: frame, text: "Cover", width: 400, height: 80 }, LOCAL);
    setAnim(doc, text, [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], LOCAL);
    const created = await makeFor(frame, "motion", "Cover test");
    const exported = await exportRoute.POST(post(`/api/makes/${created.id}/export`, { format: "png", t: 0.5 }), mctx(created.id));
    expect(exported.status).toBe(201);
    const motion = { make: created, frame, still: ((await exported.json()) as { output: MakeOutput }).output.media };
    const { saveMake } = await import("@/library/server/export/make-save");
    const snap = (await readFrame("cv", motion.frame))!;
    const path = `makes/${motion.make.id}/motion.mp4`;
    ms().addOutput(motion.make.id, { kind: "mp4", media: { root: "store", path }, width: 1920, height: 1080, bytes: 10 });
    const spec = ms().get(motion.make.id)!.spec as { motion: Record<string, unknown> };
    ms().update(motion.make.id, { spec: { ...spec, motion: { ...spec.motion, fingerprint: motionFingerprint(snap.frame, snap.children), path } } });
    const grabbed = { media: { root: "store", path: `makes/${motion.make.id}/motion-poster.jpg` } as MediaRef, width: 1920, height: 1080 };
    const done = await saveMake(fixtureScope(), ms().get(motion.make.id)!, {}, base, { poster: async () => ({ poster: grabbed, durationS: 1 }) });
    expect(done.item.cover?.media).toEqual(grabbed.media);
    expect((done.item.payload as unknown as { poster: MediaRef }).poster).toEqual(grabbed.media);
    // The fresh separate still is the fallback only when the grab fails.
    const fallback = await saveMake(fixtureScope(), ms().get(motion.make.id)!, {}, base, { poster: async () => ({ poster: null, durationS: 1 }) });
    expect(fallback.item.cover?.media).toEqual(motion.still);
  });
});
