// @vitest-environment node
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import type { RenderRequest, RenderResult } from "@stash/maker/export";
import { EDUCATIONAL_RIGHTS as EDUCATIONAL, EMPTY_MP4, jpegOf, makeTempLibrary, OPEN_RIGHTS as OPEN, REAL_JPEG, storeFile } from "./_harness";

const lib = makeTempLibrary("review-library-");
writeFileSync(join(lib, "fonts", "review-sans.ttf"), Buffer.from("synthetic font bytes"));

const docs = new Map<string, Y.Doc>();
const peer = vi.hoisted(() => ({ reads: 0 }));
vi.mock("@/agent-server/canvas-peer", async (orig) => ({
  ...(await orig<object>()),
  openCanvasPeerGrant: (canvasId: string) => ({ token: "fixture-grant", expiresAt: 0, documentName: canvasId }),
  withCanvasPeer: async (name: string, fn: (doc: Y.Doc) => unknown) => { peer.reads++; const d = docs.get(name); if (!d) throw new Error("missing"); return fn(d); },
}));
type Browser = (req: RenderRequest, deps?: { signal?: AbortSignal }) => Promise<RenderResult>;
const browser = vi.hoisted(() => ({ calls: [] as RenderRequest[], impl: null as unknown as Browser }));
vi.mock("@stash/maker/export", async (orig) => ({ ...(await orig<object>()), renderPage: (r: RenderRequest, d?: { signal?: AbortSignal }) => { browser.calls.push(r); return browser.impl(r, d); } }));

const { LOCAL, addCard, addLayer, addText, createCanvasDoc, createFrame, docInternals, placeItem, setText, setVisible } = await import("@stash/doc");
const { buildUserItem, ensurePersonalOwner, getIdentityStore, getStore, saveUpload } = await import("@stash/data");
const { CreateItemInputSchema } = await import("@stash/schema");
const { FIXTURES } = await import("@stash/schema/fixtures");
const { ExportBusyError, ExportLimitError, ExportUnavailableError } = await import("@stash/maker/export");
const { dropSnapshot, heldCount, holdSnapshot, SNAPSHOT_MAX } = await import("@/maker/motion/server/snapshots");
const { GET: framePage } = await import("@/app/export/frame/[canvasId]/[nodeId]/route");
const { ConnectError } = await import("@/agent-server/connect/broker");
const { assertReviewCurrent, renderReviewFrame } = await import("@/agent-server/connect/review-frame");
type Rights = import("@stash/schema").Rights;
type StashItem = import("@stash/schema").StashItem;

const ORIGIN = "http://127.0.0.1:5340", scope = () => ensurePersonalOwner(getIdentityStore()), store = () => getStore(scope());
function storeItem(kind: "image" | "video", title: string, rights: Rights, files: { media: Uint8Array; poster?: Uint8Array }): StashItem {
  const media = { root: "store" as const, path: saveUpload(files.media, store()).path };
  const poster = files.poster ? { root: "store" as const, path: saveUpload(files.poster, store()).path } : null;
  return store().putItem({ ...buildUserItem(CreateItemInputSchema.parse({ kind, title, payload: kind === "image" ? { media, width: 80, height: 100 } : { media, poster, width: 80, height: 100, durationS: 2 } })), rights } as StashItem);
}
function fontItem(id: string, rights: Rights, path = "fonts/review-sans.ttf"): StashItem {
  const fx = FIXTURES["font-family"];
  return store().putItem({ ...fx, id, title: "Review Sans", rights, payload: { ...fx.payload, family: "Review Sans", files: [{ ...fx.payload.files[0]!, media: { root: "library" as const, path } }], specimens: [] } } as StashItem);
}
const mediaPath = (item: StashItem) => (item.payload as { media: { path: string } }).media.path;
const layerOf = (item: StashItem) => ({ itemId: item.id, itemKind: item.kind, part: null, media: (item.payload as unknown as { media: never }).media, mediaKind: item.kind === "video" ? ("video" as const) : ("image" as const) });
const patchNode = (doc: Y.Doc, id: string, fields: Record<string, unknown>) => docInternals.tx(doc, LOCAL, () => docInternals.patch(doc, "artboards", id, fields));

let seq = 0;
function world() {
  const canvasId = `review-${++seq}`; getStore(scope()).registerCanvas(canvasId, canvasId);
  const doc = createCanvasDoc(); docs.set(canvasId, doc);
  const art = storeItem("image", "Open artwork", OPEN, { media: REAL_JPEG }), secretArt = storeItem("image", "Educational artwork", EDUCATIONAL, { media: REAL_JPEG }), adjacentArt = storeItem("image", "Adjacent artwork", EDUCATIONAL, { media: REAL_JPEG });
  const font = fontItem(`fx-review-font-${seq}`, OPEN);
  const frameId = createFrame(doc, { makeType: "ad", width: 1080, height: 1350, name: "Spring ad", background: "#ffffff", x: 0, y: 0 }, LOCAL);
  const headline = addText(doc, { frameId, x: 80, y: 80, width: 600, height: 120, text: "Spring sale", style: { fontItemId: font.id, fontFamily: "Review Sans" } }, LOCAL);
  const artLayer = addLayer(doc, { frameId, x: 80, y: 300, width: 400, height: 500, ...layerOf(art), item: art as never }, LOCAL);
  const note = addText(doc, { frameId, x: 80, y: 900, width: 600, height: 120, text: "SECRET NOTE" }, LOCAL);
  const hiddenArt = addLayer(doc, { frameId, x: 600, y: 300, width: 400, height: 500, ...layerOf(secretArt), item: secretArt as never }, LOCAL);
  setVisible(doc, [note, hiddenArt], false, LOCAL);
  const clear = addText(doc, { frameId, x: 80, y: 1100, width: 600, height: 100, text: "INVISIBLE INK", style: { opacity: 0 } }, LOCAL);
  const offFrame = addLayer(doc, { frameId, x: 1200, y: 300, width: 200, height: 200, ...layerOf(secretArt), item: secretArt as never }, LOCAL);
  placeItem(doc, { itemId: adjacentArt.id, itemKind: "image", x: 900, y: 0, width: 200, height: 250 }, LOCAL);
  addCard(doc, { cardKind: "note", title: "ADJACENT NOTE", body: "adjacent body", x: -900, y: 0 }, LOCAL);
  const neighbour = createFrame(doc, { makeType: "ad", width: 400, height: 400, name: "Neighbour", background: "#000000", x: 0, y: 1200 }, LOCAL);
  addLayer(doc, { frameId: neighbour, x: 0, y: 0, width: 400, height: 400, ...layerOf(adjacentArt), item: adjacentArt as never }, LOCAL);
  return { canvasId, doc, frameId, headline, artLayer, note, hiddenArt, clear, offFrame, art, secretArt, adjacentArt, font };
}
type World = ReturnType<typeof world>;
const inputOf = (w: World, extra: Partial<{ frameId: string; signal: AbortSignal; scope: ReturnType<typeof scope> }> = {}) => ({ canvasId: w.canvasId, frameId: w.frameId, scope: scope(), origin: ORIGIN, signal: new AbortController().signal, ...extra });
function lasting(doc: Y.Doc) {
  const db = getIdentityStore().db, tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  return { files: readdirSync(process.env.STASH_STORE_MEDIA!, { recursive: true }).map(String).sort(), rows: Object.fromEntries(tables.map((t) => [t, (db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n])), doc: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64") };
}
const pages: string[] = [];
const screenshot: Browser = async (req) => {
  const u = new URL(req.url), [, , , canvasId, nodeId] = u.pathname.split("/");
  const res = await framePage(new Request(req.url, { headers: { host: u.host } }), { params: Promise.resolve({ canvasId: decodeURIComponent(canvasId!), nodeId: decodeURIComponent(nodeId!) }) });
  expect(res.status).toBe(200); pages.push(await res.text());
  return { bytes: jpegOf(Math.round(req.width * req.scale!), Math.round(req.height * req.scale!)), contentType: "image/jpeg", blocked: [] };
};
async function rejection(p: Promise<unknown>) { const e = await p.then(() => null, (x: unknown) => x); expect(e).toBeInstanceOf(ConnectError); return e as InstanceType<typeof ConnectError>; }

beforeEach(() => { peer.reads = 0; browser.calls.length = 0; browser.impl = screenshot; pages.length = 0; });
afterEach(() => { vi.unstubAllEnvs(); expect(heldCount()).toBe(0); });
afterAll(() => rmSync(lib, { recursive: true, force: true }));

describe("renderReviewFrame & assertReviewCurrent", () => {
  it("renders visible contents without persisting, handles rotated geometry, video poster/clip & freshness rechecks", async () => {
    const w = world(), before = lasting(w.doc), out = await renderReviewFrame(inputOf(w));
    expect(lasting(w.doc)).toEqual(before); expect(out.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(out.image).toEqual({ mimeType: "image/jpeg", width: 819, height: 1024, data: jpegOf(819, 1024).toString("base64") });
    expect(browser.calls[0]).toMatchObject({ width: 1080, height: 1350, format: "jpg", javaScript: false, requireLoadedAssets: true });
    const html = pages[0]!;
    expect(html).toContain("Spring sale"); expect(html).toContain(mediaPath(w.art)); expect(html).toContain("fonts/review-sans.ttf");
    for (const absent of ["SECRET NOTE", "INVISIBLE INK", "ADJACENT NOTE", "Neighbour", mediaPath(w.secretArt), mediaPath(w.adjacentArt), w.note, w.hiddenArt, w.offFrame]) expect(html, absent).not.toContain(absent);
    expect([...html.matchAll(/data-node="([^"]+)"/g)].map((m) => m[1]).sort()).toEqual([w.headline, w.artLayer].sort());

    const wRot = world(); patchNode(wRot.doc, wRot.offFrame, { left: -600, top: -735, width: 100, height: 100, angle: 45 });
    const { revision: rotRev } = await renderReviewFrame(inputOf(wRot));
    patchNode(wRot.doc, wRot.offFrame, { left: -560, top: -695 });
    await expect(assertReviewCurrent(inputOf(wRot), rotRev)).rejects.toMatchObject({ status: 403 });

    const wVid = world(), withPoster = storeItem("video", "Open clip", OPEN, { media: EMPTY_MP4, poster: REAL_JPEG }), poster = (withPoster.payload as { poster: { path: string } }).poster.path;
    const clip = addLayer(wVid.doc, { frameId: wVid.frameId, x: 600, y: 900, width: 300, height: 200, ...layerOf(withPoster), item: withPoster as never }, LOCAL);
    await renderReviewFrame(inputOf(wVid)); expect(pages.at(-1)).toContain(poster); expect(pages.at(-1)).not.toContain(mediaPath(withPoster));
    rmSync(storeFile(poster)); expect((await rejection(renderReviewFrame(inputOf(wVid)))).status).toBe(422);
    const bare = storeItem("video", "Bare clip", OPEN, { media: EMPTY_MP4 });
    patchNode(wVid.doc, clip, { itemId: bare.id, media: { root: "store", path: mediaPath(bare) } });
    await renderReviewFrame(inputOf(wVid)); expect(pages.at(-1)).toContain(mediaPath(bare));

    // Freshness rechecks: hidden edit ok; same-mtime bytes, visible secret, font style, rights, headline & mid-render edit fail.
    const wf = world(), file = storeFile(mediaPath(wf.art)); utimesSync(file, 1700000000, 1700000000);
    const { revision } = await renderReviewFrame(inputOf(wf));
    setText(wf.doc, wf.note, "hidden edit", LOCAL); await expect(assertReviewCurrent(inputOf(wf), revision)).resolves.toBeUndefined();
    const changed = Buffer.from(REAL_JPEG); changed[5] = changed[5]! ^ 1; writeFileSync(file, changed); utimesSync(file, 1700000000, 1700000000);
    await expect(assertReviewCurrent(inputOf(wf), revision)).rejects.toMatchObject({ status: 409 }); writeFileSync(file, REAL_JPEG);
    setVisible(wf.doc, [wf.hiddenArt], true, LOCAL); expect((await rejection(assertReviewCurrent(inputOf(wf), revision))).status).toBe(403); setVisible(wf.doc, [wf.hiddenArt], false, LOCAL);
    const fp = wf.font.payload as { files: object[] };
    store().putItem({ ...wf.font, payload: { ...fp, files: fp.files.map((f) => ({ ...f, style: "italic" })) } } as StashItem); expect((await rejection(assertReviewCurrent(inputOf(wf), revision))).status).toBe(409); store().putItem(wf.font);
    store().putItem({ ...wf.art, rights: { ...OPEN, note: "Restamped." } } as StashItem); expect((await rejection(assertReviewCurrent(inputOf(wf), revision))).status).toBe(409);
    store().putItem({ ...wf.art, rights: { ...OPEN, redistribution: false } } as StashItem); expect((await rejection(assertReviewCurrent(inputOf(wf), revision))).status).toBe(403);
    store().putItem(wf.art); setText(wf.doc, wf.headline, "Summer", LOCAL); expect((await rejection(assertReviewCurrent(inputOf(wf), revision))).status).toBe(409);
    const wMid = world(); browser.impl = async (r, d) => { setText(wMid.doc, wMid.headline, "Mid-render", LOCAL); return screenshot(r, d); };
    expect((await rejection(renderReviewFrame(inputOf(wMid)))).status).toBe(409);
  });

  it("refuses unshareable frames, uncleared rights, bad/missing media/fonts, bounds, renderer failures, cancel & mode", async () => {
    const w = world();
    expect((await rejection(renderReviewFrame(inputOf(w, { frameId: "gone" })))).status).toBe(404);
    expect((await rejection(renderReviewFrame(inputOf(w, { frameId: w.headline })))).status).toBe(404);
    setVisible(w.doc, [w.frameId], false, LOCAL); expect((await rejection(renderReviewFrame(inputOf(w)))).message).toMatch(/hidden/);
    const empty = createFrame(w.doc, { makeType: "site", width: 400, height: 400, name: "Empty", x: 3000, y: 0 }, LOCAL);
    expect((await rejection(renderReviewFrame(inputOf(w, { frameId: empty })))).status).toBe(422);
    for (const [re, fields] of [[/page view/, { makeType: "site", makeId: `m_${"a".repeat(32)}`, sitePage: "about" }], [/built site/, { makeType: "site", makeId: `m_${"b".repeat(32)}` }], [/narrow/i, { width: 8192, height: 64 }]] as [RegExp, Record<string, unknown>][]) {
      const s = world(); patchNode(s.doc, s.frameId, fields);
      expect((await rejection(renderReviewFrame(inputOf(s))))).toMatchObject({ status: 422, message: expect.stringMatching(re) });
    }
    for (const [fn, status, re] of [
      [(x: World) => store().putItem({ ...x.art, rights: EDUCATIONAL } as StashItem), 403, /Open artwork/],
      [(x: World) => store().putItem({ ...x.art, rights: { ...OPEN, basis: "unreviewed" } } as StashItem), 403, /Open artwork/],
      [(x: World) => store().putItem({ ...x.art, rights: { ...OPEN, setAt: "" } } as StashItem), 403, /Open artwork/],
      [(x: World) => store().putItem({ ...x.font, rights: EDUCATIONAL } as StashItem), 403, /Review Sans/],
      [(x: World) => patchNode(x.doc, x.artLayer, { media: { root: "store", path: mediaPath(x.secretArt) } }), 422, /does not match/],
      [(x: World) => patchNode(x.doc, x.artLayer, { media: { root: "remote", url: "https://example.com/a.jpg" } }), 422, /remote media/],
      [(x: World) => rmSync(storeFile(mediaPath(x.art))), 422, /missing/],
      [(x: World) => patchNode(x.doc, x.headline, { fontItemId: "fx-no-such-font" }), 422, /font that is no longer/],
      [(x: World) => store().putItem({ ...x.font, payload: { ...(x.font.payload as object), files: [{ ...(x.font.payload as { files: object[] }).files[0], media: { root: "library", path: "fonts/gone.ttf" } }] } } as StashItem), 422, /missing/],
    ] as [(x: World) => void, number, RegExp][]) { const x = world(); fn(x); expect(await rejection(renderReviewFrame(inputOf(x)))).toMatchObject({ status, message: expect.stringMatching(re) }); }

    const crowded = world(); const tpl = crowded.doc.getMap<Y.Map<unknown>>("artboards").get(crowded.headline)!.toJSON(); crowded.doc.transact(() => { const a = crowded.doc.getMap<Y.Map<unknown>>("artboards"); for (let i = 0; i < 400; i++) { const m = new Y.Map<unknown>(); for (const [k, v] of Object.entries(tpl)) m.set(k, v); m.set("id", `ov_${i}`); a.set(`ov_${i}`, m); } }, LOCAL);
    expect((await rejection(renderReviewFrame(inputOf(crowded)))).status).toBe(413);
    const heavy = world(); truncateSync(storeFile(mediaPath(heavy.art)), 151 * 1024 * 1024);
    expect((await rejection(renderReviewFrame(inputOf(heavy)))).status).toBe(413);
    const wCap = world(), others = Array.from({ length: SNAPSHOT_MAX }, () => holdSnapshot("o", "f", { frame: {} as never, children: [] }));
    try { expect((await rejection(renderReviewFrame(inputOf(wCap)))).status).toBe(429); } finally { others.forEach(dropSnapshot); }

    const wErr = world();
    for (const [impl, status] of [
      [async (r: RenderRequest) => ({ ...(await screenshot(r)), blocked: ["http://127.0.0.1:5340/x.jpg"] }), 422],
      [async () => ({ bytes: Buffer.from("not img"), contentType: "image/jpeg", blocked: [] }), 502],
      [async () => ({ bytes: jpegOf(80, 100), contentType: "image/jpeg", blocked: [] }), 502],
      [async () => ({ bytes: Buffer.concat([jpegOf(819, 1024), Buffer.alloc(1_600_000)]), contentType: "image/jpeg", blocked: [] }), 413],
      [async () => { throw new ExportBusyError("busy"); }, 429], [async () => { throw new ExportUnavailableError("none"); }, 503],
      [async () => { throw new ExportLimitError("export took longer than 20000 ms"); }, 504],
      [async () => { throw new Error("page crashed /secret/path"); }, 502],
    ] as [Browser, number][]) {
      browser.impl = impl; const e = await rejection(renderReviewFrame(inputOf(wErr)));
      expect(e.status).toBe(status); expect(e.message).not.toMatch(/secret\/path/); expect(heldCount()).toBe(0);
    }

    const beforeAc = new AbortController(); beforeAc.abort();
    expect((await rejection(renderReviewFrame(inputOf(wErr, { signal: beforeAc.signal })))).status).toBe(409);
    const duringAc = new AbortController();
    browser.impl = (_r, d) => new Promise((_, rej) => { d?.signal?.addEventListener("abort", () => rej(new Error("cancelled"))); queueMicrotask(() => duringAc.abort()); });
    expect((await rejection(renderReviewFrame(inputOf(wErr, { signal: duringAc.signal })))).status).toBe(409);
    expect((await rejection(renderReviewFrame(inputOf(wErr, { scope: { workspaceId: "other", userId: scope().userId } })))).status).toBe(403);
    expect((await rejection(renderReviewFrame({ ...inputOf(wErr), canvasId: "not-registered" }))).status).toBe(404);
    vi.stubEnv("STASH_AUTH_MODE", "google"); expect((await rejection(renderReviewFrame(inputOf(wErr)))).status).toBe(403);
  });
});
