// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Integrator follow-up to W3-0: the agent's export_frame and save_make on a further frame of a multi-frame make
 * (storyboard shot 2, brand-kit page 2) act on the existing make through the real make routes. Temp user store, REAL
 * read-only data home, in-memory canvas, fake Chromium. No generation, no model.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { addLayer, addText, createCanvasDoc, createFrame, getFrame, joinMake, setFrameMake } from "@stash/doc";
import { MakeResponseSchema, type Make, type MediaRef } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-agent-multi-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  return {
    ...real,
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => {
      const canvasId=name.replace(/^workspace:personal:project:/,"");
      if (!docs.has(canvasId)) docs.set(canvasId, createCanvasDoc());
      return fn(docs.get(canvasId)!);
    },
  };
});
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const renders: string[] = [];
// The held-snapshot token (verify R1) differs per export; its use is proven in snapshot-provenance-r1.test.ts.
const unsnap = (url: string) => url.replace(/[?&]snap=[0-9a-f]+$/, "");
vi.mock("@stash/maker/export", async (orig) => {
  const real = await orig<typeof import("@stash/maker/export")>();
  return { ...real, renderPage: async (req: { url: string }) => (renders.push(unsnap(req.url)), { bytes: PNG, contentType: "image/png", blocked: [] }) };
});

const { buildUserItem, getLibrary, getStore, MakeStore } = await import("@stash/data");
const { TOOL_HANDLERS: H, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const makesRoute = await import("@/app/api/makes/route");
const makeRoute = await import("@/app/api/makes/[makeId]/route");
const exportRoute = await import("@/app/api/makes/[makeId]/export/route");
const saveRoute = await import("@/app/api/makes/[makeId]/save/route");

const base = "http://127.0.0.1:5342";
const A = "agent:chat" as const;
const doc = createCanvasDoc();
fixtureScope("cv");
docs.set("cv", doc);

/** The agent's loopback API, answered by the real route handlers. */
async function api(path: string, init?: RequestInit): Promise<Response> {
  const req = new Request(`${base}/api${path}`, init);
  const m = path.match(/^\/makes\/([^/]+)(\/export|\/save)?$/);
  if (path === "/makes" && req.method === "POST") return makesRoute.POST(req);
  if (!m) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  const ctx = { params: Promise.resolve({ makeId: decodeURIComponent(m[1]!) }) };
  if (m[2] === "/export") return exportRoute.POST(req, ctx);
  if (m[2] === "/save") return saveRoute.POST(req, ctx);
  return makeRoute.GET(req, ctx);
}
const ctx = () =>
  ({
    config: readConfig({
      STASH_API: `${base}/api`,
      STASH_SYNC: "ws://127.0.0.1:5491",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "cv" }),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }),
      STASH_AGENT_RUN: "r_" + "c".repeat(32),
    }),
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    flush: async () => undefined,
    api,
  }) as never;
const parse = (s: unknown) => JSON.parse(String(s).slice(UNTRUSTED_PREFIX.length + 1));
const makeRows = () => new MakeStore(getStore(fixtureScope())).list({ canvasId: "cv" });
async function makeFor(frameId: string, makeType: Make["makeType"]): Promise<Make> {
  const req = new Request(`${base}/api/makes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ canvasId: "cv", frameId, makeType, title: makeType }) });
  return MakeResponseSchema.parse(await (await makesRoute.POST(req)).json()).make;
}

let media: MediaRef;
beforeAll(() => {
  const img = getLibrary()
    .summaries()
    .find((s) => s.kind === "image" && s.cover?.media.root === "library");
  if (!img?.cover) throw new Error("the data home has no local image item");
  media = img.cover.media;
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("agent tools on multi-frame makes", () => {
  let board: Make;
  let shot1 = "";
  let shot2 = "";
  beforeAll(async () => {
    shot1 = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, name: "Shot 1" }, A);
    addText(doc, { frameId: shot1, text: "Open on the street", width: 800, height: 80 }, A);
    board = await makeFor(shot1, "storyboard");
    shot2 = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 2200, y: 0, name: "Shot 2" }, A);
    joinMake(doc, shot2, board.id, 1, A);
  });

  it("export_frame on shot 2 exports it on the board's make and adds no make row", async () => {
    const before = makeRows().length;
    renders.length = 0;
    const out = parse(await H.export_frame(ctx(), { frameId: shot2, format: "png" }));
    expect(out).toMatchObject({ makeId: board.id, frameId: shot2, format: "png" });
    expect(renders).toEqual([`${base}/export/frame/cv/${shot2}`]);
    expect(makeRows().length).toBe(before);
    expect(getFrame(doc, shot2)!.makeId).toBe(board.id);
    expect(new MakeStore(getStore(fixtureScope())).get(board.id)!.outputs).toHaveLength(1);
  });

  it("save_make on shot 2 saves the board with madeFrom from every frame", async () => {
    const unreviewed = getStore(fixtureScope()).putItem(buildUserItem({ kind: "link", title: "Unreviewed ref", payload: { url: "https://example.com/ref" } } as never));
    addLayer(doc, { frameId: shot2, width: 600, height: 400, itemId: unreviewed.id, itemKind: "image", media, mediaKind: "image", role: "component" }, A);
    const before = makeRows().length;
    const out = parse(await H.save_make(ctx(), { frameId: shot2 }));
    expect(out).toMatchObject({ makeId: board.id, kind: "image", rights: "educational" });
    const item = getStore(fixtureScope()).getItem(out.itemId)!;
    expect(item.provenance.madeFrom!.map((m) => m.itemId)).toContain(unreviewed.id);
    expect(makeRows().length).toBe(before);
    // By make id with shot 2 named as the frame: the same make.
    expect(parse(await H.save_make(ctx(), { makeId: board.id, frameId: shot2 })).makeId).toBe(board.id);
  });

  it("a brand-kit page carrying its kit's makeId exports on that kit", async () => {
    const page1 = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 4000, name: "Kit" }, A);
    const kit = await makeFor(page1, "brand-kit");
    const page2 = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 1600, y: 4000, name: "Kit 2" }, A);
    joinMake(doc, page2, kit.id, 1, A);
    const before = makeRows().length;
    renders.length = 0;
    expect(parse(await H.export_frame(ctx(), { frameId: page2, format: "png" }))).toMatchObject({ makeId: kit.id, frameId: page2 });
    expect(renders).toEqual([`${base}/export/frame/cv/${page2}`]);
    expect(makeRows().length).toBe(before);
  });

  it("a single-frame ad still gets its own make on first export, and the same make after", async () => {
    const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 8000, name: "Ad" }, A);
    const before = makeRows().length;
    const first = parse(await H.export_frame(ctx(), { frameId: ad, format: "png" }));
    expect(makeRows().length).toBe(before + 1);
    expect(getFrame(doc, ad)!.makeId).toBe(first.makeId);
    const again = parse(await H.export_frame(ctx(), { frameId: ad, format: "png" }));
    expect(again.makeId).toBe(first.makeId);
    expect(makeRows().length).toBe(before + 1);
    expect(parse(await H.save_make(ctx(), { frameId: ad })).makeId).toBe(first.makeId);
  });
});

describe("verify R9: a single-frame make is never taken from another frame", () => {
  it("export_frame on a duplicated ad that still names the original's make exports on its own make", async () => {
    const ad1 = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 6000, name: "Ad" }, A);
    const adMake = await makeFor(ad1, "ad");
    setFrameMake(doc, ad1, adMake.id, A);
    const ad2 = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 1400, y: 6000, name: "Ad copy" }, A);
    setFrameMake(doc, ad2, adMake.id, A);
    renders.length = 0;
    const out = parse(await H.export_frame(ctx(), { frameId: ad2, format: "png" }));
    expect(out.makeId).not.toBe(adMake.id);
    expect(new MakeStore(getStore(fixtureScope())).get(out.makeId)).toMatchObject({ frameId: ad2, makeType: "ad" });
    expect(new MakeStore(getStore(fixtureScope())).get(adMake.id)?.outputs).toHaveLength(0);
    expect(renders).toEqual([`${base}/export/frame/cv/${ad2}`]);
  });
});
