// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
import { afterAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { addText, createCanvasDoc, createFrame, LOCAL, setAnim, setFrameMake, setText } from "@stash/doc";
import { MakeResponseSchema, type Make, type MakeOutput, type MediaRef } from "@stash/schema";
import { BASE, PNG, cleanupTempStore, initTempStore, mctx, post } from "./helpers";

const dir = initTempStore("stash-r1-");
const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => ({
  ...(await orig<typeof import("@/agent-server/canvas-peer")>()),
  withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => fn(docs.get(name.replace(/^workspace:personal:project:/, ""))!),
}));
const around = { edit: () => undefined as void, undo: () => undefined as void };
const pages: string[] = [];
vi.mock("@stash/maker/export", async (orig) => ({
  ...(await orig<typeof import("@stash/maker/export")>()),
  renderPage: async (req: { url: string }) => { around.edit(); pages.push(await load(req.url)); around.undo(); return { bytes: PNG, contentType: "image/png", blocked: [] }; },
}));

const { getStore, MakeStore } = await import("@stash/data");
const { readFrame, readMakeFrames } = await import("@/library/server/export/frame-source");
const { sheetProvenance } = await import("@/library/server/export/sheet-provenance");
const { saveMake } = await import("@/library/server/export/make-save");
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
  const [, , kind, canvasId, id] = new URL(url).pathname.split("/") as [string, string, string, string, string];
  const res = kind === "frame"
    ? await framePage.GET(new Request(url), { params: Promise.resolve({ canvasId, nodeId: id }) })
    : await (kind === "storyboard" ? sheetPage : flowPage).GET(new Request(url), { params: Promise.resolve({ canvasId, makeId: id }) });
  return res.status === 200 ? await res.text() : `HTTP ${res.status}`;
}

const doc = createCanvasDoc();
fixtureScope("cv");
docs.set("cv", doc);
const ms = () => new MakeStore(getStore(fixtureScope()));
const makeFor = async (frameId: string, makeType: Make["makeType"], title: string) =>
  MakeResponseSchema.parse(await (await makesRoute.POST(post("/api/makes", { canvasId: "cv", frameId, makeType, title }))).json()).make;
const editThenUndo = (textId: string, makeId: string, text: string, title: string) => {
  around.edit = () => { setText(doc, textId, "EDITED DURING CAPTURE", LOCAL); ms().update(makeId, { title: "Renamed during capture" }); };
  around.undo = () => { setText(doc, textId, text, LOCAL); ms().update(makeId, { title }); };
};
afterAll(() => { around.edit = around.undo = () => undefined; cleanupTempStore(() => getStore(fixtureScope()).close(), dir); });

describe("R1: captures draw from one held read and record that read's provenance", () => {
  it.each([
    ["storyboard", "sb-wide", "Open on the street", "Street board", 0, (id: string) => sheetRoute.POST(post(`/api/makes/${id}/storyboard/sheet`, { format: "png" }), mctx(id))],
    ["app-screen", "app-iphone", "Welcome back", "Onboarding", 4000, (id: string) => flowRoute.POST(post(`/api/makes/${id}/app/flow-sheet`, { format: "png" }), mctx(id))],
  ] as const)("%s sheet ignores mid-capture edits and matches snapshot provenance", async (makeType, presetId, copy, title, y, run) => {
    const f1 = createFrame(doc, { makeType, presetId, x: 0, y }, LOCAL), text = addText(doc, { frameId: f1, text: copy, width: 300, height: 60 }, LOCAL);
    const make = await makeFor(f1, makeType, title);
    setFrameMake(doc, f1, make.id, LOCAL);
    createFrame(doc, { makeType, presetId, x: 2200, y, makeId: make.id, page: 1 }, LOCAL);
    const expected = sheetProvenance(await readMakeFrames("cv", make.id));
    editThenUndo(text, make.id, copy, title);
    pages.length = 0;
    const res = await run(make.id);
    expect([res.status, pages.length, pages[0]?.includes(copy), pages[0]?.includes(title), pages[0]?.includes("EDITED DURING CAPTURE"), pages[0]?.includes("Renamed during capture"), heldCount()]).toEqual([201, 1, true, true, false, false, 0]);
    expect(((await res.json()) as { output: MakeOutput }).output.provenance).toEqual(expected);
  });

  it("motion poster uses held snapshot and Save to Made prefers grabbed MP4 poster over separate still", async () => {
    const frame = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 9000 }, LOCAL), text = addText(doc, { frameId: frame, text: "Hello", width: 400, height: 80 }, LOCAL);
    setAnim(doc, text, [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], LOCAL);
    const make = await makeFor(frame, "motion", "Promo"), snap = (await readFrame("cv", frame))!;
    editThenUndo(text, make.id, "Hello", "Promo");
    pages.length = 0;
    const res = await exportRoute.POST(post(`/api/makes/${make.id}/export`, { format: "png", t: 0.5 }), mctx(make.id));
    const body = (await res.json()) as { make: Make; output: MakeOutput };
    expect([res.status, pages.length, pages[0]?.includes("Hello"), pages[0]?.includes("EDITED DURING CAPTURE"), heldCount()]).toEqual([201, 1, true, false, 0]);
    expect((body.make.spec as { motion: { poster: { fingerprint: string } } }).motion.poster.fingerprint).toBe(motionFingerprint(snap.frame, snap.children));

    around.edit = around.undo = () => undefined;
    const path = `makes/${make.id}/motion.mp4`;
    ms().addOutput(make.id, { kind: "mp4", media: { root: "store", path }, width: 1920, height: 1080, bytes: 10 });
    const spec = ms().get(make.id)!.spec as { motion: Record<string, unknown> };
    ms().update(make.id, { spec: { ...spec, motion: { ...spec.motion, fingerprint: motionFingerprint(snap.frame, snap.children), path } } });
    const grabbed = { media: { root: "store", path: `makes/${make.id}/motion-poster.jpg` } as MediaRef, width: 1920, height: 1080 };
    const done = await saveMake(fixtureScope(), ms().get(make.id)!, {}, BASE, { poster: async () => ({ poster: grabbed, durationS: 1 }) });
    expect([done.item.cover?.media, (done.item.payload as unknown as { poster: MediaRef }).poster]).toEqual([grabbed.media, grabbed.media]);
    expect((await saveMake(fixtureScope(), ms().get(make.id)!, {}, BASE, { poster: async () => ({ poster: null, durationS: 1 }) })).item.cover?.media).toEqual(body.output.media);
  });
});
