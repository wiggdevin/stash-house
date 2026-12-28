// @vitest-environment node
// "Closest to your saves" end to end, on synthetic pictures. Finds are decoded by ffmpeg (tools/ci/mac-only-web.txt);
// DNS and fetch are stubbed, and nothing goes online.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InspirationTasteSchema, type InspirationTaste, type StoreScope } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { useInsightHome } from "../insights/flow-kit";
import { between, cool, png, warm } from "./pictures";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), ffmpeg: true, decoding: null as null | (() => Promise<void>) }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("@stash/maker/clip", async (original) => { const real = await original<typeof import("@stash/maker/clip")>(); return { ...real, resolveFfmpeg: () => (mocks.ffmpeg ? real.resolveFfmpeg() : null) }; });
vi.mock("@/insights-server/pixels", async (original) => { const real = await original<typeof import("@/insights-server/pixels")>(); return { ...real, pixelStage: async (...a: Parameters<typeof real.pixelStage>) => { await mocks.decoding?.(); return real.pixelStage(...a); } }; });
useInsightHome("taste");
const { createSmartBoard, getStore, LIBRARY_INSIGHT_SCOPE, setFavorite } = await import("@stash/data");
const { analysed, keep, newWorkspace, pixelsOf, teammate } = await import("./taste-home");
const { addInspiration, forgetThumbsForTests, inspirationThumb, saveInspiration } = await import("@/inspiration/server/service");
const { forgetLooksForTests, inspirationTaste } = await import("@/inspiration/server/taste");
const route = await import("@/app/api/inspiration/[id]/taste/route");

let pages: Record<string, () => Response | Promise<Response>>, asked: string[], serial = 0;
beforeEach(() => {
  mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]); mocks.ffmpeg = true; mocks.decoding = null;
  forgetThumbsForTests(); forgetLooksForTests(); vi.stubEnv("STASH_AUTH_MODE", "open");
  pages = {}; asked = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => { const url = input instanceof Request ? input.url : String(input); asked.push(url); return pages[url]?.() ?? new Response("no", { status: 404 }); }));
});
afterEach(() => { vi.unstubAllGlobals(); });
afterAll(() => { vi.unstubAllEnvs(); });

const answer = (bytes: Uint8Array) => new Response(Buffer.from(bytes), { headers: { "content-type": "image/png" } });
/** A collection of these pictures; null is one whose site answers 404. */
async function collection(scope: StoreScope, frames: (Uint8Array | null)[]): Promise<{ id: string; urls: string[] }> {
  const tag = `c${serial++}`, urls = frames.map((_, i) => `https://finds.test/${tag}/${i}.png`);
  frames.forEach((f, i) => { if (f) pages[urls[i]!] = () => answer(png(f)); });
  const { collection: c } = await addInspiration(scope, { brief: tag, results: urls.map((imageUrl, i) => ({ source: "Gallery", title: `Find ${i}`, pageUrl: `https://finds.test/${tag}/${i}`, imageUrl, tags: [] })) });
  return { id: c.id, urls };
}
const WARM = Array.from({ length: 9 }, (_, i) => pixelsOf(warm(i))), COOL = Array.from({ length: 9 }, (_, i) => pixelsOf(cool(i)));
function saves(scope: StoreScope, looks = [...WARM, ...COOL], title = "Board"): { board: string; ids: string[] } {
  const board = getStore(scope).createBoard({ title }).id;
  return { board, ids: looks.map((p, i) => keep(scope, `${title} save ${i}`, p, [board])) };
}
const ready = (t: InspirationTaste) => { if (!t.ready) throw new Error(`not ready: ${t.reason}`); return t; };

describe("closest to your saves", () => {
  it("ranks a find from either cluster before one in between, and names a save that is really near", async () => {
    const scope = newWorkspace(), { board, ids } = saves(scope), { id, urls } = await collection(scope, [between(), warm(12), cool(12)]);
    const t = ready(await inspirationTaste(scope, id));
    expect(InspirationTasteSchema.parse(t)).toEqual(t);
    expect(t.order.map((o) => o.index).slice(0, 2).sort()).toEqual([1, 2]);
    expect(t.order[2]!.index).toBe(0);
    for (const [index, cluster] of [[1, ids.slice(0, 9)], [2, ids.slice(9)]] as const) {
      const { near } = t.order.find((o) => o.index === index)!;
      expect([cluster.includes(near.itemId), near.boardId, near.title]).toEqual([true, board, `Board save ${ids.indexOf(near.itemId)}`]);
    }
    expect([t.learnedFrom, t.unread, t.partial]).toEqual([{ items: 18, boards: 1 }, [], false]);
    // Only the finds' own pictures were asked for, once, and the same question has the same answer.
    expect(await inspirationTaste(scope, id)).toEqual(t);
    expect([...asked].sort()).toEqual([...urls].sort());
  });
  it("learns from this workspace alone", async () => {
    const mine = newWorkspace(), other = newWorkspace(), { ids } = saves(mine, WARM.concat(WARM.slice(0, 3))), theirs = saves(other);
    const { id } = await collection(mine, [cool(1), warm(1)]), t = ready(await inspirationTaste(mine, id));
    expect(t.learnedFrom.items).toBe(12);
    expect(t.order.every((o) => ids.includes(o.near.itemId))).toBe(true);
    await expect(inspirationTaste(other, id)).rejects.toMatchObject({ status: 404 });
    await expect(inspirationTaste(mine, id, [theirs.board])).rejects.toMatchObject({ status: 404 });
  });
  it("learns from the collection's owner alone, not from others in the workspace", async () => {
    const owner = newWorkspace(), mate = teammate(owner), { board } = saves(owner, WARM.concat(WARM.slice(0, 2))), { id } = await collection(owner, [cool(1), warm(1)]);
    const theirs = keep(mate, "Theirs", pixelsOf(cool(1)), [board]); setFavorite(getStore(mate), theirs, true);
    const none = { ready: false, learnedFrom: { items: 11, boards: 1 }, reason: "too_few_saves" };
    expect(await inspirationTaste(owner, id)).toMatchObject(none);
    expect(await inspirationTaste(owner, id, [board])).toMatchObject(none);
    keep(owner, "Twelfth", WARM[3]!, [board]);
    const t = ready(await inspirationTaste(owner, id));
    expect([t.learnedFrom.items, t.order.some((o) => o.near.itemId === theirs), t.order[0]!.index]).toEqual([12, false, 1]);
    await expect(inspirationTaste(mate, id)).rejects.toMatchObject({ status: 404 });
  });
  it("counts a damaged analysis as not read", async () => {
    const scope = newWorkspace(), { board } = saves(scope, WARM.concat(WARM.slice(0, 2))), { id } = await collection(scope, [warm(1)]);
    analysed(scope.workspaceId, keep(scope, "Empty", null, [board]), { ...WARM[0]!, palette: [], descriptor: [] });
    analysed(scope.workspaceId, keep(scope, "No colour", null, [board]), { ...WARM[0]!, palette: [{ hex: "nothex", weight: 1 }] });
    expect(await inspirationTaste(scope, id)).toMatchObject({ ready: false, learnedFrom: { items: 11 }, reason: "too_few_read" });
    keep(scope, "Twelfth", WARM[3]!, [board]);
    expect(ready(await inspirationTaste(scope, id)).order).toHaveLength(1);
  });
  it("leaves out a crop of a crop of what was saved from this collection, also once the ones before it are deleted", async () => {
    const scope = newWorkspace(), store = getStore(scope), { board } = saves(scope), { id } = await collection(scope, [between(), warm(12)]), { itemId } = await saveInspiration(scope, id, 0);
    keep(scope, "Last crop", pixelsOf(between()), [board], (x) => ({ ...x, provenance: { ...x.provenance, origin: "derived", derivedFrom: { itemId: "deleted-crop", part: null }, sourceMeta: { cropOfItemId: itemId } } }));
    expect(ready(await inspirationTaste(scope, id)).learnedFrom.items).toBe(18);
    expect(store.deleteItem(itemId)).not.toBeNull();
    expect(ready(await inspirationTaste(scope, id)).learnedFrom.items).toBe(18);
  });
  it("describes the picture that is shown when an address starts to answer with another one", async () => {
    const scope = newWorkspace(), { ids } = saves(scope), { id, urls } = await collection(scope, [warm(1)]), warmSave = async () => ids.indexOf(ready(await inspirationTaste(scope, id)).order[0]!.near.itemId) < 9;
    expect(await warmSave()).toBe(true);
    pages[urls[0]!] = () => answer(png(cool(1)));
    // Still held, so still shown: the first picture.
    expect([await warmSave(), asked.length]).toEqual([true, 1]);
    forgetThumbsForTests(); // as when newer thumbnails push it out
    await inspirationThumb(scope, id, 0); // the page shows the new one
    expect(await warmSave()).toBe(false);
    pages[urls[0]!] = () => answer(png(warm(1)));
    forgetThumbsForTests();
    // Nobody looked since. The look stands for a short while, and then the picture is read again.
    expect([await warmSave(), asked.length]).toEqual([false, 2]);
    const now = Date.now(), clock = vi.spyOn(Date, "now").mockImplementation(() => now + 121_000);
    try { expect([await warmSave(), asked.length]).toEqual([true, 3]); } finally { clock.mockRestore(); }
  });
  it("holds only a few pictures at a time, from download to decoded, across collections", async () => {
    const scope = newWorkspace(); saves(scope);
    const a = await collection(scope, Array.from({ length: 8 }, (_, i) => warm(i))), b = await collection(scope, Array.from({ length: 8 }, (_, i) => cool(i)));
    let decoding = 0, most = 0, free!: () => void;
    const gate = new Promise<void>((go) => { free = go; });
    mocks.decoding = async () => { most = Math.max(most, ++decoding); await gate; decoding--; };
    const both = Promise.all([inspirationTaste(scope, a.id), inspirationTaste(scope, b.id)]);
    await vi.waitFor(() => expect(decoding).toBe(6));
    await new Promise((go) => setTimeout(go, 200));
    expect([asked.length, decoding]).toEqual([6, 6]); // no seventh picture was even asked for while six wait for a decoder
    free();
    expect((await both).map((t) => ready(t).order.length)).toEqual([8, 8]);
    expect([most, asked.length]).toEqual([6, 16]);
  });
  it("leaves out own work, made items, crops of either and what was saved from this collection", async () => {
    const scope = newWorkspace(), { board } = saves(scope), look = pixelsOf(between()), at = [board];
    const own = keep(scope, "Own", look, at, (x) => ({ ...x, rights: { ...x.rights, use: "owned" } }));
    keep(scope, "Made", look, at, (x) => ({ ...x, provenance: { ...x.provenance, madeFrom: [], sourceMeta: { makeId: "m_1" } } }));
    keep(scope, "Crop of own", look, at, (x) => ({ ...x, provenance: { ...x.provenance, origin: "derived", derivedFrom: { itemId: own, part: null } } }));
    const { id } = await collection(scope, [between(), warm(12)]), { itemId } = await saveInspiration(scope, id, 0);
    getStore(scope).addSaves(board, [itemId]); analysed(scope.workspaceId, itemId, look);
    const t = ready(await inspirationTaste(scope, id));
    expect([t.learnedFrom.items, t.order.map((o) => o.index)]).toEqual([18, [1, 0]]);
    // Another collection may learn from that save.
    expect(ready(await inspirationTaste(scope, (await collection(scope, [between()])).id))).toMatchObject({ learnedFrom: { items: 19 }, order: [{ index: 0, near: { itemId } }] });
  });
  it("counts favourites, and items on no board or strays on a smart board not at all", async () => {
    const scope = newWorkspace(), store = getStore(scope), { ids } = saves(scope, WARM.concat(WARM.slice(0, 2)));
    const liked = keep(scope, "Liked", pixelsOf(cool(4))); setFavorite(store, liked, true); setFavorite(store, ids[0]!, true);
    keep(scope, "Loose", pixelsOf(cool(5)));
    const smart = createSmartBoard(store, { title: "Smart" }, JSON.stringify({ q: "Loose" })).id, { id } = await collection(scope, [cool(4)]);
    expect(ready(await inspirationTaste(scope, id))).toMatchObject({ learnedFrom: { items: 12, boards: 1 }, order: [{ near: { itemId: liked, title: "Liked", boardId: null } }] });
    await expect(inspirationTaste(scope, id, [smart])).rejects.toMatchObject({ status: 404 });
    await expect(inspirationTaste(scope, id, ["made"])).rejects.toMatchObject({ status: 404 });
  });
  it("never invents an order from too few saves, and downloads nothing then", async () => {
    const scope = newWorkspace(), { board } = saves(scope, WARM.concat(WARM.slice(0, 2))), { id } = await collection(scope, [warm(1)]);
    expect(await inspirationTaste(scope, id)).toEqual({ ready: false, learnedFrom: { items: 11, boards: 1 }, needed: 12, reason: "too_few_saves" });
    const waiting = keep(scope, "Waiting", null, [board]);
    expect(await inspirationTaste(scope, id)).toMatchObject({ ready: false, learnedFrom: { items: 11 }, reason: "too_few_read" });
    expect(asked).toEqual([]);
    analysed(scope.workspaceId, waiting, WARM[0]!);
    expect((await inspirationTaste(scope, id)).ready).toBe(true);
  });
  it("lists finds it cannot read last, in collected order, and tries them again next time", async () => {
    const scope = newWorkspace(), { id, urls } = await (saves(scope), collection(scope, [null, warm(2), between(), cool(2)]));
    pages[urls[2]!] = () => answer(png(warm(0)).slice(0, 60)); // starts like a PNG and never becomes one
    const t = ready(await inspirationTaste(scope, id));
    expect([t.order.map((o) => o.index).sort(), t.unread, t.partial]).toEqual([[1, 3], [0, 2], false]);
    pages[urls[0]!] = () => answer(png(warm(1)));
    expect(ready(await inspirationTaste(scope, id)).unread).toEqual([2]);
  });
  it("answers in time with what it has read, and picks up from there when asked again", async () => {
    const scope = newWorkspace(), { id, urls } = await (saves(scope), collection(scope, [cool(1), warm(1), null]));
    let release!: () => void;
    const held = new Promise<void>((go) => { release = go; });
    pages[urls[0]!] = async () => { await held; return answer(png(cool(1))); };
    pages[urls[2]!] = async () => { await held; throw new Error("connection lost"); }; // fails after the answer went out
    const began = Date.now(), first = ready(await inspirationTaste(scope, id, [], 1_500));
    expect(Date.now() - began).toBeLessThan(5_000);
    expect([first.order.map((o) => o.index), first.unread, first.partial]).toEqual([[1], [0, 2], true]);
    const next = inspirationTaste(scope, id);
    release();
    const second = ready(await next);
    expect([second.order.map((o) => o.index).sort(), second.unread, second.partial]).toEqual([[0, 1], [2], false]);
    expect(asked.filter((u) => u === urls[0])).toHaveLength(1);
  });
  it("says so when pictures cannot be decoded here at all", async () => {
    const scope = newWorkspace(), { id } = await (saves(scope), collection(scope, [warm(1)]));
    mocks.ffmpeg = false;
    await expect(inspirationTaste(scope, id)).rejects.toMatchObject({ status: 503 });
  });
});

describe("GET /api/inspiration/[id]/taste", () => {
  const get = (id: string, query = "", headers = {}) => route.GET(new Request(`http://127.0.0.1:5590/api/inspiration/${id}/taste${query}`, { headers }), { params: Promise.resolve({ id }) });
  it("learns from the boards asked for, a library board too, and refuses one it does not know", async () => {
    const scope = fixtureScope(), a = saves(scope, WARM.concat(WARM.slice(0, 3)), "Warm"), b = saves(scope, COOL.concat(COOL.slice(0, 3)), "Cool"), { id } = await collection(scope, [warm(1), cool(1)]);
    setFavorite(getStore(scope), keep(scope, "Liked", pixelsOf(between())), true);
    const read = async (query: string) => InspirationTasteSchema.parse(await (await get(id, query)).json());
    expect(await read("")).toMatchObject({ ready: true, learnedFrom: { items: 25, boards: 2 } });
    const warmOnly = ready(await read(`?boards=${a.board}`));
    expect([warmOnly.learnedFrom, warmOnly.order.map((o) => o.index), warmOnly.order.every((o) => o.near.boardId === a.board)]).toEqual([{ items: 12, boards: 1 }, [0, 1], true]);
    expect(ready(await read(`?boards=${b.board}`)).order[0]!.index).toBe(1);
    analysed(LIBRARY_INSIGHT_SCOPE, "lib-red", WARM[0]!);
    expect(await read("?boards=lib")).toMatchObject({ ready: false, learnedFrom: { items: 1, boards: 1 }, reason: "too_few_saves" });
    expect(await read(`?boards=lib&boards=${a.board}`)).toMatchObject({ ready: true, learnedFrom: { items: 13, boards: 2 } });
    const before = asked.length, unknown = await get(id, `?boards=${a.board}&boards=nope`);
    expect([unknown.status, (await unknown.json()).error]).toEqual([404, "unknown board"]);
    expect([(await get(id, "?boards=")).status, (await get(id, "?" + "boards=x&".repeat(101))).status, (await get("ic_0123456789abcdef")).status, (await get("nope")).status]).toEqual([400, 400, 404, 404]);
    expect(asked).toHaveLength(before);
  });
  it("in open mode answers a request marked as a run like any other, and says which methods it takes", async () => {
    const { id } = await collection(fixtureScope(), [warm(1)]), res = await get(id, "", { "x-stash-agent-run": "r_1" });
    expect([res.status, res.headers.get("cache-control")]).toEqual([200, "no-store"]);
    const options = await route.OPTIONS(new Request(`http://127.0.0.1:5590/api/inspiration/${id}/taste`, { method: "OPTIONS" }));
    expect([options.status, options.headers.get("allow")]).toEqual([204, "GET, HEAD, OPTIONS"]);
  });
});
