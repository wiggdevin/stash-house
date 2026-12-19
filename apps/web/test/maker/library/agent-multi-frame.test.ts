// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { addLayer, addText, createCanvasDoc, createFrame, getFrame, joinMake, setFrameMake } from "@stash/doc";
import { MakeResponseSchema, type Make, type MediaRef } from "@stash/schema";
import { BASE, PNG, cleanupTempStore, firstLibraryImage, initTempStore, post, unsnap } from "./helpers";

const dir = initTempStore("stash-agent-multi-");
const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => ({
  ...(await orig<typeof import("@/agent-server/canvas-peer")>()),
  withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => {
    const id = name.replace(/^workspace:personal:project:/, "");
    if (!docs.has(id)) docs.set(id, createCanvasDoc());
    return fn(docs.get(id)!);
  },
}));
const renders: string[] = [];
vi.mock("@stash/maker/export", async (orig) => ({
  ...(await orig<typeof import("@stash/maker/export")>()),
  renderPage: async (req: { url: string }) => (renders.push(unsnap(req.url)), { bytes: PNG, contentType: "image/png", blocked: [] }),
}));

const { buildUserItem, getLibrary, getStore, MakeStore } = await import("@stash/data");
const { TOOL_HANDLERS: H, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const makesRoute = await import("@/app/api/makes/route");
const makeRoute = await import("@/app/api/makes/[makeId]/route");
const exportRoute = await import("@/app/api/makes/[makeId]/export/route");
const saveRoute = await import("@/app/api/makes/[makeId]/save/route");

const A = "agent:chat" as const, doc = createCanvasDoc();
fixtureScope("cv");
docs.set("cv", doc);
const ms = () => new MakeStore(getStore(fixtureScope()));

async function api(path: string, init?: RequestInit): Promise<Response> {
  const req = new Request(`${BASE}/api${path}`, init);
  if (path === "/makes" && req.method === "POST") return makesRoute.POST(req);
  const m = path.match(/^\/makes\/([^/]+)(\/export|\/save)?$/);
  if (!m) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  const c = { params: Promise.resolve({ makeId: decodeURIComponent(m[1]!) }) };
  return m[2] === "/export" ? exportRoute.POST(req, c) : m[2] === "/save" ? saveRoute.POST(req, c) : makeRoute.GET(req, c);
}
const ctx = () => ({
  config: readConfig({
    STASH_API: `${BASE}/api`, STASH_SYNC: "ws://127.0.0.1:5491", STASH_AGENT_NAME: "chat",
    STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "cv" }),
    STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }),
    STASH_AGENT_RUN: "r_" + "c".repeat(32),
  }),
  canvas: doc, budget: { generations: 0, removals: 0 }, flush: async () => undefined, api,
}) as never;
const parse = (s: unknown) => JSON.parse(String(s).slice(UNTRUSTED_PREFIX.length + 1));
const makeFor = async (frameId: string, makeType: Make["makeType"]) => MakeResponseSchema.parse(await (await makesRoute.POST(post("/api/makes", { canvasId: "cv", frameId, makeType, title: makeType }))).json()).make;

let media: MediaRef;
beforeAll(() => { media = firstLibraryImage(getLibrary().summaries()).media; });
afterAll(() => cleanupTempStore(() => getStore(fixtureScope()).close(), dir));

describe("agent tools on multi-frame and single-frame makes", () => {
  it("exports/saves further frames on their existing multi-frame make and mints separate makes for single-frame copies", async () => {
    const shot1 = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, name: "Shot 1" }, A);
    addText(doc, { frameId: shot1, text: "Open on the street", width: 800, height: 80 }, A);
    const board = await makeFor(shot1, "storyboard");
    const shot2 = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 2200, y: 0, name: "Shot 2" }, A);
    joinMake(doc, shot2, board.id, 1, A);

    const rows = () => ms().list({ canvasId: "cv" }).length, before = rows();
    renders.length = 0;
    expect(parse(await H.export_frame(ctx(), { frameId: shot2, format: "png" }))).toMatchObject({ makeId: board.id, frameId: shot2, format: "png" });
    expect([renders, rows(), getFrame(doc, shot2)!.makeId, ms().get(board.id)!.outputs.length]).toEqual([[`${BASE}/export/frame/cv/${shot2}`], before, board.id, 1]);

    const unreviewed = getStore(fixtureScope()).putItem(buildUserItem({ kind: "link", title: "Ref", payload: { url: "https://example.com/ref" } } as never));
    addLayer(doc, { frameId: shot2, width: 600, height: 400, itemId: unreviewed.id, itemKind: "image", media, mediaKind: "image", role: "component" }, A);
    const saved = parse(await H.save_make(ctx(), { frameId: shot2 }));
    expect([saved.makeId, saved.kind, saved.rights, getStore(fixtureScope()).getItem(saved.itemId)!.provenance.madeFrom!.some((m) => m.itemId === unreviewed.id), rows(), parse(await H.save_make(ctx(), { makeId: board.id, frameId: shot2 })).makeId])
      .toEqual([board.id, "image", "educational", true, before, board.id]);

    const p1 = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 4000, name: "Kit" }, A), kit = await makeFor(p1, "brand-kit");
    const p2 = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 1600, y: 4000, name: "Kit 2" }, A);
    joinMake(doc, p2, kit.id, 1, A);
    const beforeKit = rows();
    renders.length = 0;
    expect([parse(await H.export_frame(ctx(), { frameId: p2, format: "png" })).makeId, renders, rows()]).toEqual([kit.id, [`${BASE}/export/frame/cv/${p2}`], beforeKit]);

    const ad1 = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 8000, name: "Ad" }, A), bAd = rows();
    const first = parse(await H.export_frame(ctx(), { frameId: ad1, format: "png" }));
    expect([rows(), getFrame(doc, ad1)!.makeId, parse(await H.export_frame(ctx(), { frameId: ad1, format: "png" })).makeId, parse(await H.save_make(ctx(), { frameId: ad1 })).makeId]).toEqual([bAd + 1, first.makeId, first.makeId, first.makeId]);

    const ad2 = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 1400, y: 8000, name: "Ad copy" }, A);
    setFrameMake(doc, ad2, first.makeId, A);
    renders.length = 0;
    const dup = parse(await H.export_frame(ctx(), { frameId: ad2, format: "png" }));
    expect([dup.makeId !== first.makeId, ms().get(dup.makeId)?.frameId, renders]).toEqual([true, ad2, [`${BASE}/export/frame/cv/${ad2}`]]);
  });
});
