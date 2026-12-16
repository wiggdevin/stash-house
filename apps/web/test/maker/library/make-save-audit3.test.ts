// @vitest-environment node
/**
 * Save-back findings of the 2026-12-15 audit (wave 3): a sync outage is a 503, not "still syncing" (opus-library-kinds-r3-0);
 * a board deleted during the render answers 400 (neon-library-kinds-r1-8); a clip saved with its provenance-bearing
 * still leaves no unused per-save poster JPEG behind (astra-library-kinds-r1-4).
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addText, createCanvasDoc, createFrame, frameChildren, getFrame } from "@stash/doc";
import { fixtureScope } from "../../fixture-store";
import { timeline } from "../clip/fixtures";

const dir = mkdtempSync(join(tmpdir(), "stash-save-audit3-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { getStore, MakeStore } = await import("@stash/data");
const { saveMake } = await import("@/library/server/export/make-save");
const { CanvasPeerError } = await import("@/agent-server/canvas-peer");
const { makeErrorResponse } = await import("@/library/server/export/errors");

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const origin = "http://127.0.0.1:5810";
const store = () => getStore(fixtureScope());
let doc: ReturnType<typeof createCanvasDoc>;
let frameId: string;
const snap = () => ({ frame: getFrame(doc, frameId)!, children: frameChildren(doc, frameId) });

beforeAll(() => {
  fixtureScope("cv1");
  doc = createCanvasDoc();
  frameId = createFrame(doc, { makeType: "ad", width: 600, height: 400, x: 0, y: 0, background: "#F4EFE6" }, "local-user");
  addText(doc, { frameId, x: 10, y: 10, width: 200, height: 40, text: "Hi" }, "local-user");
});
afterAll(() => {
  store().close();
  rmSync(dir, { recursive: true, force: true });
});

describe("saveMake audit wave 3", () => {
  it("a canvas outage while reading the frame answers 503 canvas unavailable, not 409 still syncing", async () => {
    const make = new MakeStore(store()).ensure({ canvasId: "cv1", frameId, makeType: "ad", title: "Outage ad" });
    const read = async () => { throw new CanvasPeerError("sync server timed out"); };
    const render = async () => ({ bytes: PNG, contentType: "image/png", blocked: [] });
    const err = await saveMake(fixtureScope(), make, { expectFrame: "f".repeat(16) }, origin, { render, read, link: async () => undefined, lookup: () => null }).catch((e) => e);
    expect(makeErrorResponse(err).status).toBe(503);
  });

  it("without expectFrame an outage still falls back to the newest export, as before", async () => {
    const makes = new MakeStore(store());
    const make = makes.ensure({ canvasId: "cv1", frameId, makeType: "ad", title: "Fallback ad" });
    makes.update(make.id, {}, { bumpRev: true });
    const earlier = makes.addOutput(make.id, { kind: "png", media: { root: "store", path: `makes/${make.id}/earlier.png` }, width: 600, height: 400, bytes: 10 });
    const read = async () => { throw new CanvasPeerError("sync server timed out"); };
    const { item } = await saveMake(fixtureScope(), earlier, {}, origin, { read, link: async () => undefined, lookup: () => null });
    expect((item.payload as { media: { path: string } }).media.path).toBe(`makes/${make.id}/earlier.png`);
  });

  it("a board deleted while the make renders answers 400 unknown board, not 500", async () => {
    const make = new MakeStore(store()).ensure({ canvasId: "cv1", frameId, makeType: "ad", title: "Race ad" });
    const board = store().createBoard({ title: "Goes away" });
    const render = async () => {
      store().deleteBoard(board.id);
      return { bytes: PNG, contentType: "image/png", blocked: [] };
    };
    const err = await saveMake(fixtureScope(), make, { boardIds: [board.id] }, origin, { render, read: async () => snap() as never, link: async () => undefined, lookup: () => null }).catch((e) => e);
    expect(err).toMatchObject({ status: 400 });
    expect(makeErrorResponse(err).status).toBe(400);
  });

  it("a clip that keeps its provenance-bearing still removes the poster JPEG grabbed for this save", async () => {
    const clipFrame = createFrame(doc, { makeType: "clip", width: 600, height: 400, x: 0, y: 0 }, "local-user");
    const makes = new MakeStore(store());
    const make = makes.ensure({ canvasId: "cv1", frameId: clipFrame, makeType: "clip", title: "Clip" });
    makes.update(make.id, { spec: { timeline: timeline(1) } }, { bumpRev: true });
    makes.addOutput(make.id, { kind: "png", media: { root: "store", path: `makes/${make.id}/still.png` }, width: 1920, height: 1080, bytes: 10, provenance: { fingerprint: "abc", madeFrom: [] } });
    const ready = makes.addOutput(make.id, { kind: "mp4", media: { root: "store", path: `makes/${make.id}/clip.mp4` }, width: 1920, height: 1080, bytes: 10 });
    const rel = `makes/${make.id}/clip-poster-${crypto.randomUUID()}.jpg`;
    const abs = join(dir, "store", "workspaces", "personal", rel);
    const poster = async () => {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, "jpg");
      return { poster: { media: { root: "store" as const, path: rel }, width: 1920, height: 1080 }, durationS: 2 };
    };
    const read = async () => ({ frame: getFrame(doc, clipFrame)!, children: [] }) as never;
    const { item } = await saveMake(fixtureScope(), ready, {}, origin, { read, poster, link: async () => undefined, lookup: (id: string) => store().getItem(id) });
    expect((item.payload as { poster: { path: string } }).poster.path).toBe(`makes/${make.id}/still.png`);
    expect(existsSync(abs)).toBe(false);
  });
});
