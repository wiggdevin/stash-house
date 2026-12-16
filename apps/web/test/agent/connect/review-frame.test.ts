// @vitest-environment node
/**
 * #13 frame review, renderer slice: renderReviewFrame / assertReviewCurrent. The canvas peer (sync server) and the
 * browser (Chromium) are the only fakes. The frame is a real Y.Doc built with @stash/doc ops and read by the real
 * readFrame; the fake browser loads the real /export/frame page with the held `?snap=` token, so the test sees the HTML
 * the reviewer's pixels come from. Synthetic library (empty library.json plus one font file) and store items only.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Y from "yjs";
import type { RenderRequest, RenderResult } from "@stash/maker/export";

const lib = mkdtempSync(join(dirname(process.env.STASH_DB!), "review-library-"));
writeFileSync(join(lib, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-12", boards: [], items: [] }));
mkdirSync(join(lib, "fonts"), { recursive: true });
writeFileSync(join(lib, "fonts", "review-sans.ttf"), Buffer.from("synthetic font bytes"));
process.env.STASH_DATA_HOME = lib;

const docs = new Map<string, Y.Doc>();
const peer = vi.hoisted(() => ({ reads: 0, onRead: null as null | (() => void) }));
vi.mock("@/agent-server/canvas-peer", async (orig) => ({
  ...(await orig<object>()),
  openCanvasPeerGrant: (canvasId: string) => ({ token: "fixture-grant", expiresAt: 0, documentName: canvasId }),
  withCanvasPeer: async (name: string, fn: (doc: Y.Doc) => unknown) => {
    peer.reads++;
    peer.onRead?.();
    const doc = docs.get(name);
    if (!doc) throw new Error("no such fixture canvas");
    return fn(doc);
  },
}));
type Browser = (req: RenderRequest, deps?: { signal?: AbortSignal }) => Promise<RenderResult>;
const browser = vi.hoisted(() => ({ calls: [] as RenderRequest[], impl: null as unknown as Browser }));
vi.mock("@stash/maker/export", async (orig) => ({
  ...(await orig<object>()),
  renderPage: (req: RenderRequest, deps?: { signal?: AbortSignal }) => {
    browser.calls.push(req);
    return browser.impl(req, deps);
  },
}));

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

const ORIGIN = "http://127.0.0.1:5340";
/** A real 80x100 baseline JPEG (same bytes as view-frame.test.ts); also the upload files. */
const REAL_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCABkAFADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AnATtgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//Z",
  "base64",
);
/** The smallest mp4 the upload sniffer takes: an ftyp and an empty moov box. */
const MP4 = Buffer.from([0, 0, 0, 16, ...Buffer.from("ftypisom"), 0, 0, 2, 0, 0, 0, 0, 8, ...Buffer.from("moov")]);
/** A JPEG header (SOF0) that inspectImage reads as width x height: what the fake browser "screenshots". */
const jpegOf = (width: number, height: number) =>
  Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0xff, 0xd9]);

const OPEN: Rights = {
  use: "open-licence", educationalUse: true, commercialUse: true, redistribution: true, licence: "CC-BY-4.0",
  attribution: "Synthetic fixture.", note: "Synthetic review fixture.", basis: "synthetic test stamp", setAt: "2026-12-12",
};
const EDUCATIONAL: Rights = { ...OPEN, use: "educational", commercialUse: false, redistribution: false, licence: undefined, basis: "owner stamp" };

const scope = () => ensurePersonalOwner(getIdentityStore());
const store = () => getStore(scope());
function storeItem(kind: "image" | "video", title: string, rights: Rights, files: { media: Buffer; poster?: Buffer }): StashItem {
  const media = { root: "store" as const, path: saveUpload(files.media, store()).path };
  const poster = files.poster ? { root: "store" as const, path: saveUpload(files.poster, store()).path } : null;
  const payload = kind === "image" ? { media, width: 80, height: 100 } : { media, poster, width: 80, height: 100, durationS: 2 };
  const item = buildUserItem(CreateItemInputSchema.parse({ kind, title, payload }));
  return store().putItem({ ...item, rights } as StashItem);
}
function fontItem(id: string, rights: Rights, path = "fonts/review-sans.ttf"): StashItem {
  const fx = FIXTURES["font-family"];
  const files = [{ ...fx.payload.files[0]!, media: { root: "library" as const, path } }];
  return store().putItem({ ...fx, id, title: "Review Sans", rights, payload: { ...fx.payload, family: "Review Sans", files, specimens: [] } } as StashItem);
}
const layerOf = (item: StashItem) => ({ itemId: item.id, itemKind: item.kind, part: null, media: (item.payload as unknown as { media: never }).media, mediaKind: item.kind === "video" ? ("video" as const) : ("image" as const) });

let seq = 0;
/**
 * A selected 1080x1350 ad frame at world (0,0) with: visible text in a cleared library font, a visible cleared image,
 * a hidden note, a hidden educational layer, an educational layer entirely outside the frame box; next to it an
 * educational item card, a note card and a second frame with its own artwork.
 */
function world() {
  const canvasId = `review-${++seq}`;
  getStore(scope()).registerCanvas(canvasId, canvasId);
  const doc = createCanvasDoc();
  docs.set(canvasId, doc);
  const art = storeItem("image", "Open artwork", OPEN, { media: REAL_JPEG });
  const secretArt = storeItem("image", "Educational artwork", EDUCATIONAL, { media: REAL_JPEG });
  const adjacentArt = storeItem("image", "Adjacent artwork", EDUCATIONAL, { media: REAL_JPEG });
  const font = fontItem(`fx-review-font-${seq}`, OPEN);
  const frameId = createFrame(doc, { makeType: "ad", width: 1080, height: 1350, name: "Spring ad", background: "#ffffff", x: 0, y: 0 }, LOCAL);
  const headline = addText(doc, { frameId, x: 80, y: 80, width: 600, height: 120, text: "Spring sale", style: { fontItemId: font.id, fontFamily: "Review Sans" } }, LOCAL);
  const artLayer = addLayer(doc, { frameId, x: 80, y: 300, width: 400, height: 500, ...layerOf(art), item: art as never }, LOCAL);
  const note = addText(doc, { frameId, x: 80, y: 900, width: 600, height: 120, text: "SECRET NOTE do not share" }, LOCAL);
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
const inputOf = (w: World, extra: Partial<{ frameId: string; signal: AbortSignal; scope: ReturnType<typeof scope> }> = {}) => ({
  canvasId: w.canvasId, frameId: w.frameId, scope: scope(), origin: ORIGIN, signal: new AbortController().signal, ...extra,
});
const mediaPath = (item: StashItem) => (item.payload as { media: { path: string } }).media.path;
const patchNode = (doc: Y.Doc, id: string, fields: Record<string, unknown>) => docInternals.tx(doc, LOCAL, () => docInternals.patch(doc, "artboards", id, fields));
const storeFile = (path: string) => join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", path);
/** What a lasting export would change: store media files, every store table's row count, the canvas document. */
function lasting(doc: Y.Doc) {
  const db = getIdentityStore().db;
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map(({ name }) => name);
  return {
    files: readdirSync(process.env.STASH_STORE_MEDIA!, { recursive: true }).map(String).sort(),
    rows: Object.fromEntries(tables.map((t) => [t, (db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n])),
    doc: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
  };
}

/** The fake browser: loads the real export page for the URL it is given, then "screenshots" it at the asked size. */
const pages: string[] = [];
async function loadPage(req: RenderRequest): Promise<string> {
  const url = new URL(req.url);
  const [, , , canvasId, nodeId] = url.pathname.split("/");
  const res = await framePage(new Request(req.url, { headers: { host: url.host } }), { params: Promise.resolve({ canvasId: decodeURIComponent(canvasId!), nodeId: decodeURIComponent(nodeId!) }) });
  expect(res.status).toBe(200);
  const html = await res.text();
  pages.push(html);
  return html;
}
const screenshot: Browser = async (req) => {
  await loadPage(req);
  return { bytes: jpegOf(Math.round(req.width * req.scale!), Math.round(req.height * req.scale!)), contentType: "image/jpeg", blocked: [] };
};

async function rejection(p: Promise<unknown>): Promise<InstanceType<typeof ConnectError>> {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(ConnectError);
  return e as InstanceType<typeof ConnectError>;
}

beforeEach(() => {
  peer.reads = 0;
  peer.onRead = null;
  browser.calls.length = 0;
  browser.impl = screenshot;
  pages.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  expect(heldCount()).toBe(0);
});
afterAll(() => rmSync(lib, { recursive: true, force: true }));

describe("renderReviewFrame", () => {
  it("detects changed bytes even when size and modification time match", async () => {
    const w = world();
    const file = storeFile(mediaPath(w.art));
    const time = 1700000000;
    utimesSync(file, time, time);
    const { revision } = await renderReviewFrame(inputOf(w));
    const changed = Buffer.from(REAL_JPEG);
    changed[5] = changed[5]! ^ 1;
    writeFileSync(file, changed);
    utimesSync(file, time, time);
    await expect(assertReviewCurrent(inputOf(w), revision)).rejects.toMatchObject({ status: 409 });
  });

  it("excludes rotated layers that miss a corner but includes a crossing layer", async () => {
    const w = world();
    patchNode(w.doc, w.offFrame, { left: -600, top: -735, width: 100, height: 100, angle: 45 });
    const { revision } = await renderReviewFrame(inputOf(w));
    patchNode(w.doc, w.offFrame, { left: -560, top: -695 });
    await expect(assertReviewCurrent(inputOf(w), revision)).rejects.toMatchObject({ status: 403 });
  });

  it("rejects aspect ratios too narrow for review before rendering", async () => {
    const w = world();
    patchNode(w.doc, w.frameId, { width: 8192, height: 64 });
    await expect(renderReviewFrame(inputOf(w))).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/narrow/i) });
    expect(browser.calls).toHaveLength(0);
  });

  it("renders the selected frame once as one bounded JPEG of only its visible contents, through the held export page", async () => {
    const w = world();
    const before = lasting(w.doc);
    const out = await renderReviewFrame(inputOf(w));
    expect(lasting(w.doc)).toEqual(before);
    expect(out.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(out.image).toEqual({ mimeType: "image/jpeg", width: 819, height: 1024, data: jpegOf(819, 1024).toString("base64") });
    expect(browser.calls).toHaveLength(1);
    const [call] = browser.calls;
    expect(call).toMatchObject({ width: 1080, height: 1350, format: "jpg", javaScript: false, requireLoadedAssets: true });
    expect(call!.url).toMatch(new RegExp(`^${ORIGIN}/export/frame/${w.canvasId}/${w.frameId}\\?snap=[0-9a-f]{32}$`));
    const html = pages[0]!;
    expect(html).toContain("Spring sale");
    expect(html).toContain(mediaPath(w.art));
    expect(html).toContain("fonts/review-sans.ttf");
    for (const absent of ["SECRET NOTE", "INVISIBLE INK", w.clear, "ADJACENT NOTE", "adjacent body", "Neighbour", mediaPath(w.secretArt), mediaPath(w.adjacentArt), w.note, w.hiddenArt, w.offFrame]) {
      expect(html, absent).not.toContain(absent);
    }
    expect([...html.matchAll(/data-node="([^"]+)"/g)].map((m) => m[1]).sort()).toEqual([w.headline, w.artLayer].sort());
    expect(heldCount()).toBe(0);
  });

  it("rechecks freshness, sources and rights without rendering again; hidden-only edits stay current", async () => {
    const w = world();
    const { revision } = await renderReviewFrame(inputOf(w));
    await expect(assertReviewCurrent(inputOf(w), revision)).resolves.toBeUndefined();
    setText(w.doc, w.note, "SECRET NOTE, edited while hidden", LOCAL);
    await expect(assertReviewCurrent(inputOf(w), revision)).resolves.toBeUndefined();
    setText(w.doc, w.headline, "Summer sale", LOCAL);
    expect((await rejection(assertReviewCurrent(inputOf(w), revision))).status).toBe(409);
    expect(browser.calls).toHaveLength(1);

    const fresh = world();
    const first = await renderReviewFrame(inputOf(fresh));
    setVisible(fresh.doc, [fresh.hiddenArt], true, LOCAL);
    const shown = await rejection(assertReviewCurrent(inputOf(fresh), first.revision));
    expect(shown.status).toBe(403);
    expect(shown.message).toContain("Educational artwork");
    setVisible(fresh.doc, [fresh.hiddenArt], false, LOCAL);
    await expect(assertReviewCurrent(inputOf(fresh), first.revision)).resolves.toBeUndefined();
    const file = join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", mediaPath(fresh.art));
    writeFileSync(file, Buffer.concat([REAL_JPEG, REAL_JPEG]));
    expect((await rejection(assertReviewCurrent(inputOf(fresh), first.revision))).status).toBe(409);
    writeFileSync(file, REAL_JPEG);
    const second = await renderReviewFrame(inputOf(fresh));
    const fontPayload = fresh.font.payload as { files: object[] };
    store().putItem({ ...fresh.font, payload: { ...fontPayload, files: fontPayload.files.map((f) => ({ ...f, style: "italic" })) } } as StashItem);
    expect((await rejection(assertReviewCurrent(inputOf(fresh), second.revision))).status).toBe(409);
    store().putItem(fresh.font);
    await expect(assertReviewCurrent(inputOf(fresh), second.revision)).resolves.toBeUndefined();
    store().putItem({ ...fresh.art, rights: { ...OPEN, note: "Restamped." } } as StashItem);
    expect((await rejection(assertReviewCurrent(inputOf(fresh), second.revision))).status).toBe(409);
    store().putItem({ ...fresh.art, rights: { ...OPEN, redistribution: false } } as StashItem);
    expect((await rejection(assertReviewCurrent(inputOf(fresh), second.revision))).status).toBe(403);
    expect(browser.calls).toHaveLength(3);
  });

  it("refuses a frame that changes while it renders and drops the held copy", async () => {
    const w = world();
    browser.impl = async (req, deps) => {
      setText(w.doc, w.headline, "Changed mid-render", LOCAL);
      return screenshot(req, deps);
    };
    const e = await rejection(renderReviewFrame(inputOf(w)));
    expect(e.status).toBe(409);
    expect(e.message).toMatch(/changed/);
    expect(pages[0]).toContain("Spring sale");
  });

  it("refuses a missing or hidden frame and site frames this renderer cannot draw, before any render", async () => {
    const w = world();
    expect((await rejection(renderReviewFrame(inputOf(w, { frameId: "gone" })))).status).toBe(404);
    expect((await rejection(renderReviewFrame(inputOf(w, { frameId: w.headline })))).status).toBe(404);
    setVisible(w.doc, [w.frameId], false, LOCAL);
    expect((await rejection(renderReviewFrame(inputOf(w)))).message).toMatch(/hidden/);
    const sites: [RegExp, Record<string, unknown>][] = [
      [/page view/, { makeType: "site", makeId: `m_${"a".repeat(32)}`, sitePage: "about" }],
      [/built site/, { makeType: "site", makeId: `m_${"b".repeat(32)}` }],
    ];
    for (const [label, fields] of sites) {
      const s = world();
      patchNode(s.doc, s.frameId, fields);
      const e = await rejection(renderReviewFrame(inputOf(s)));
      expect(e.status, String(label)).toBe(422);
      expect(e.message).toMatch(label);
    }
    const empty = createFrame(w.doc, { makeType: "site", width: 400, height: 400, name: "Empty site", x: 3000, y: 0 }, LOCAL);
    expect(await rejection(renderReviewFrame(inputOf(w, { frameId: empty })))).toMatchObject({ status: 422, message: expect.stringMatching(/nothing visible/) });
    expect(browser.calls).toHaveLength(0);
  });

  it("refuses visible sources whose sharing rights are not proved, naming them", async () => {
    const cases: [string, (w: World) => void, RegExp][] = [
      ["educational image", (w) => store().putItem({ ...w.art, rights: EDUCATIONAL } as StashItem), /Open artwork/],
      ["unreviewed stamp", (w) => store().putItem({ ...w.art, rights: { ...OPEN, basis: "unreviewed" } } as StashItem), /Open artwork/],
      ["no stamp date", (w) => store().putItem({ ...w.art, rights: { ...OPEN, setAt: "" } } as StashItem), /Open artwork/],
      ["own work, not redistributable", (w) => store().putItem({ ...w.art, rights: { ...OPEN, use: "owned", redistribution: false } } as StashItem), /Open artwork/],
      ["font", (w) => store().putItem({ ...w.font, rights: EDUCATIONAL } as StashItem), /Review Sans/],
    ];
    for (const [label, change, name] of cases) {
      const w = world();
      change(w);
      const e = await rejection(renderReviewFrame(inputOf(w)));
      expect(e.status, label).toBe(403);
      expect(e.message, label).toMatch(name);
    }
    expect(browser.calls).toHaveLength(0);
  });

  it("refuses a layer whose media is not its item's, remote media, missing or blocked files and a missing font", async () => {
    const cases: [string, (w: World) => void, RegExp][] = [
      ["mismatch", (w) => patchNode(w.doc, w.artLayer, { media: { root: "store", path: mediaPath(w.secretArt) } }), /does not match its item "Open artwork"/],
      ["claims another item", (w) => patchNode(w.doc, w.hiddenArt, { visible: true, itemId: w.art.id }), /does not match its item "Open artwork"/],
      ["remote", (w) => patchNode(w.doc, w.artLayer, { media: { root: "remote", url: "https://example.com/a.jpg" } }), /remote media/],
      ["missing file", (w) => rmSync(join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", mediaPath(w.art))), /"Open artwork" has a media file that is missing/],
      ["unregistered file", (w) => {
        const path = `uploads/u_${"c".repeat(32)}.jpg`;
        writeFileSync(join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", path), REAL_JPEG);
        const item = store().putItem({ ...w.art, id: `u_${"d".repeat(32)}`, payload: { ...(w.art.payload as object), media: { root: "store", path } } } as StashItem);
        patchNode(w.doc, w.artLayer, { itemId: item.id, media: { root: "store", path } });
      }, /"Open artwork" has a media file that is missing or not allowed/],
      ["missing font item", (w) => patchNode(w.doc, w.headline, { fontItemId: "fx-no-such-font" }), /font that is no longer/],
      ["missing font file", (w) => store().putItem({ ...w.font, payload: { ...(w.font.payload as object), files: [{ ...(w.font.payload as { files: object[] }).files[0], media: { root: "library", path: "fonts/gone.ttf" } }] } } as StashItem), /font "Review Sans" has a media file that is missing/],
    ];
    for (const [label, change, reason] of cases) {
      const w = world();
      change(w);
      const e = await rejection(renderReviewFrame(inputOf(w)));
      expect(e.status, label).toBe(422);
      expect(e.message, label).toMatch(reason);
    }
    expect(browser.calls).toHaveLength(0);
  });

  it("checks the still a video layer draws: its poster, else the video file", async () => {
    const w = world();
    const withPoster = storeItem("video", "Open clip", OPEN, { media: MP4, poster: REAL_JPEG });
    const poster = (withPoster.payload as { poster: { path: string } }).poster.path;
    const clip = addLayer(w.doc, { frameId: w.frameId, x: 600, y: 900, width: 300, height: 200, ...layerOf(withPoster), item: withPoster as never }, LOCAL);
    await renderReviewFrame(inputOf(w));
    expect(pages[0]).toContain(poster);
    expect(pages[0]).not.toContain(mediaPath(withPoster));
    rmSync(join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", poster));
    expect((await rejection(renderReviewFrame(inputOf(w)))).status).toBe(422);
    const bare = storeItem("video", "Open bare clip", OPEN, { media: MP4 });
    patchNode(w.doc, clip, { itemId: bare.id, media: { root: "store", path: mediaPath(bare) } });
    await renderReviewFrame(inputOf(w));
    expect(pages.at(-1)).toContain(mediaPath(bare));
  });

  it("refuses blocked loads and invalid or oversized output, maps renderer failures, and always drops the held copy", async () => {
    const w = world();
    const outcomes: [string, Browser, number][] = [
      ["blocked load", async (r) => ({ ...(await screenshot(r)), blocked: ["http://127.0.0.1:5340/media/store/x.jpg"] }), 422],
      ["not a jpeg", async () => ({ bytes: Buffer.from("not an image"), contentType: "image/jpeg", blocked: [] }), 502],
      ["wrong size", async () => ({ bytes: jpegOf(80, 100), contentType: "image/jpeg", blocked: [] }), 502],
      ["oversized", async () => ({ bytes: Buffer.concat([jpegOf(819, 1024), Buffer.alloc(1_600_000)]), contentType: "image/jpeg", blocked: [] }), 413],
      ["busy", async () => { throw new ExportBusyError("busy"); }, 429],
      ["no browser", async () => { throw new ExportUnavailableError("none"); }, 503],
      ["timeout", async () => { throw new ExportLimitError("export took longer than 20000 ms"); }, 504],
      ["bad origin", async () => { throw new ExportLimitError("export url must be loopback http(s)"); }, 502],
      ["crash", async () => { throw new Error("page crashed /secret/path"); }, 502],
    ];
    for (const [label, impl, status] of outcomes) {
      browser.impl = impl;
      const e = await rejection(renderReviewFrame(inputOf(w)));
      expect(e.status, label).toBe(status);
      expect(e.message, label).not.toMatch(/secret\/path/);
      expect(heldCount(), label).toBe(0);
    }
  });

  it("answers 429 without rendering when every snapshot slot is held, and keeps the others' holds", async () => {
    const w = world();
    const others = Array.from({ length: SNAPSHOT_MAX }, () => holdSnapshot("other-canvas", "other-frame", { frame: {} as never, children: [] }));
    try {
      expect((await rejection(renderReviewFrame(inputOf(w)))).status).toBe(429);
      expect(heldCount()).toBe(SNAPSHOT_MAX);
      expect(browser.calls).toHaveLength(0);
    } finally {
      others.forEach(dropSnapshot);
    }
  });

  it("refuses frames past the view bounds before rendering: too many visible layers, too much media", async () => {
    const crowded = world();
    for (let i = 0; i < 200; i++) addText(crowded.doc, { frameId: crowded.frameId, x: i, y: 1200, width: 10, height: 10, text: `t${i}` }, LOCAL);
    expect((await rejection(renderReviewFrame(inputOf(crowded))))).toMatchObject({ status: 413, message: expect.stringMatching(/layers/) });
    const heavy = world();
    truncateSync(storeFile(mediaPath(heavy.art)), 151 * 1024 * 1024);
    expect(statSync(storeFile(mediaPath(heavy.art))).size).toBe(151 * 1024 * 1024);
    expect((await rejection(renderReviewFrame(inputOf(heavy))))).toMatchObject({ status: 413, message: expect.stringMatching(/media/) });
    expect(browser.calls).toHaveLength(0);
  });

  it("stops on cancellation before the read and during the render, dropping the held copy", async () => {
    const w = world();
    const before = new AbortController();
    before.abort();
    expect((await rejection(renderReviewFrame(inputOf(w, { signal: before.signal })))).status).toBe(409);
    expect(peer.reads).toBe(0);
    const during = new AbortController();
    let held = -1;
    browser.impl = (_req, deps) =>
      new Promise((_, reject) => {
        held = heldCount();
        deps?.signal?.addEventListener("abort", () => reject(new Error("export cancelled")));
        queueMicrotask(() => during.abort());
      });
    const e = await rejection(renderReviewFrame(inputOf(w, { signal: during.signal })));
    expect(e.status).toBe(409);
    expect(held).toBe(1);
    expect(heldCount()).toBe(0);
    const late = new AbortController();
    await expect(assertReviewCurrent(inputOf(w, { signal: (late.abort(), late.signal) }), "0".repeat(64))).rejects.toMatchObject({ status: 409 });
  });

  it("fails closed outside the owner's open-mode workspace", async () => {
    const w = world();
    expect((await rejection(renderReviewFrame(inputOf(w, { scope: { workspaceId: "other", userId: scope().userId } })))).status).toBe(403);
    expect((await rejection(renderReviewFrame({ ...inputOf(w), canvasId: "not-registered" }))).status).toBe(404);
    vi.stubEnv("STASH_AUTH_MODE", "google");
    expect((await rejection(renderReviewFrame(inputOf(w)))).status).toBe(403);
    expect(peer.reads).toBe(0);
    expect(browser.calls).toHaveLength(0);
  });
});
