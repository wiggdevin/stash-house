/**
 * N2a on a real sync server: every lock and stack-order write is accepted (no refusal close), and two peers that reorder
 * at the same moment, including the tied-key rewrite path, end with the same order on both peers and on the server.
 */
import { ensurePersonalOwner, getIdentityStore } from "@stash/data";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  UPDATE_REFUSED_REASON,
  addLayer,
  addText,
  canvasDocName,
  createCanvasDoc,
  createFrame,
  createSection,
  frameChildren,
  listFrames,
  ops,
  pinLivePanel,
  reorder,
  reorderInFrame,
  setLocked,
  topLevel,
} from "@stash/doc";
import { DEFAULT_ALLOWED_ORIGINS, type SyncServerHandle } from "../src/server";
import { fixtureGrant, startTestSync } from "./fixture";

process.env.STASH_SYNC_ORIGINS = DEFAULT_ALLOWED_ORIGINS.join(",");
const U = "local-user" as const;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function start(): Promise<SyncServerHandle> {
  const dir = mkdtempSync(join(tmpdir(), "stash-sync-n2a-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const identity = getIdentityStore();
  ensurePersonalOwner(identity);
  const s = await startTestSync({ identity, dbPath: join(dir, "canvas.db"), resolveItem: (id) =>
      (id === "img-l" ? { id, kind: "image", title: "Photo", cover: null, assets: [], payload: { media: { root: "library", path: "media/a.jpg" }, width: 10, height: 10 } } : { id, kind: "image" }) as never,
  });
  cleanups.push(() => s.stop());
  return s;
}

async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A peer, with the reasons its document was closed (a refused update closes it with UPDATE_REFUSED_REASON). */
function connect(port: number, canvasId: string) {
  const doc = createCanvasDoc();
  const provider = new HocuspocusProvider({ url: `ws://127.0.0.1:${port}`, name: canvasDocName("personal", canvasId), token: fixtureGrant(canvasId).token, document: doc });
  const closed: string[] = [];
  provider.on("close", ({ event }: { event: { reason: string } }) => closed.push(event.reason));
  cleanups.push(() => provider.destroy());
  return { provider, doc, closed };
}
const settled = (p: HocuspocusProvider) => p.isSynced && p.unsyncedChanges === 0;
const serverDoc = (s: SyncServerHandle, id: string) => s.hocuspocus.documents.get(canvasDocName("personal", id))!;

/** The full top-level order with keys, and the order inside each frame: what both peers and the server must agree on. */
const snapshot = (d: Y.Doc) =>
  JSON.stringify({
    top: topLevel(d).map((n) => [n.id, n.orderIndex, n.locked]),
    layers: listFrames(d).map((f) => frameChildren(d, f.id).map((k) => [k.id, k.orderIndex])),
  });
const cards = (d: Y.Doc) => ops.listItemNodes(d).map((n) => n.id);
const frames = (d: Y.Doc) => listFrames(d).map((f) => f.id);
const keyOf = (d: Y.Doc, id: string) => (d.getMap("artboards").get(id) as Y.Map<unknown>).get("orderIndex") as string;
/** Give `id` the same key as `as`: the tie a concurrent insert can leave behind (both keys stay valid). */
const tie = (d: Y.Doc, id: string, as: string) => d.transact(() => (d.getMap("artboards").get(id) as Y.Map<unknown>).set("orderIndex", keyOf(d, as)), U);
const dupes = (d: Y.Doc) => {
  const keys = topLevel(d).map((n) => n.orderIndex);
  return keys.length - new Set(keys).size;
};

describe("N2a lock and stack order through the sync server", { timeout: 70_000 }, () => {
  it("accepts every lock and reorder write, including the tied-key rewrite across every top-level kind", async () => {
    const server = await start();
    const a = connect(server.port, "n2a-accept");
    await until(() => settled(a.provider), "initial sync");

    const c1 = ops.placeItem(a.doc, { itemId: "img-1", itemKind: "image", x: 0, y: 0 }, U);
    const f = createFrame(a.doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0 }, U);
    const t = addText(a.doc, { frameId: f, text: "Title", width: 400, height: 80 }, U);
    const m = addLayer(a.doc, { frameId: f, itemId: "img-l", itemKind: "image", media: { root: "library", path: "media/a.jpg" }, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, U);
    const c2 = ops.placeItem(a.doc, { itemId: "img-2", itemKind: "image", x: 400, y: 0 }, U);
    const s = createSection(a.doc, { left: -3000, top: 0, name: "Sec" }, U);
    const f2 = createFrame(a.doc, { makeType: "ad", presetId: "ad-square", x: 6000, y: 0 }, U);
    const p = pinLivePanel(a.doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233", "#445566"])', targetIds: [f], x: 0, y: 2000 }, U);
    const c3 = ops.placeItem(a.doc, { itemId: "img-3", itemKind: "image", x: 800, y: 0 }, U);

    setLocked(a.doc, [c1, f], true, U);
    setLocked(a.doc, [c1, f], false, U);
    reorder(a.doc, c1, "front", U);
    reorder(a.doc, f2, "back", U);
    reorder(a.doc, f, "forward", U);
    reorderInFrame(a.doc, t, "front", U);
    reorder(a.doc, p, "back", U);
    reorder(a.doc, s, "front", U);
    expect(cards(a.doc)).toEqual([c2, c3, c1]);
    expect(frames(a.doc)).toEqual([f2, f]);
    expect(frameChildren(a.doc, f).map((k) => k.id)).toEqual([m, t]);

    // A tie inside the card band: the next step lands between the tied keys, so every top-level key is rewritten.
    tie(a.doc, c3, c2);
    const before = { layers: frameChildren(a.doc, f).map((k) => k.id), frames: frames(a.doc) };
    reorder(a.doc, c1, "back", U);
    reorder(a.doc, c1, "forward", U);
    expect(dupes(a.doc)).toBe(0);
    expect(cards(a.doc)[1]).toBe(c1);
    expect(frameChildren(a.doc, f).map((k) => k.id)).toEqual(before.layers);
    expect(frames(a.doc)).toEqual(before.frames);

    await until(() => settled(a.provider) && snapshot(serverDoc(server, "n2a-accept")) === snapshot(a.doc), "server holds A's order");
    expect(a.closed).toEqual([]);
    expect(a.closed).not.toContain(UPDATE_REFUSED_REASON);
  });

  it("two peers reordering cards and frames at the same moment converge on one order", async () => {
    const server = await start();
    const a = connect(server.port, "n2a-race");
    const b = connect(server.port, "n2a-race");
    await until(() => settled(a.provider) && settled(b.provider), "initial sync");
    const ids = [0, 1, 2, 3].map((i) => ops.placeItem(a.doc, { itemId: `img-${i}`, itemKind: "image", x: i * 400, y: 0 }, U));
    const fs = [0, 1, 2].map((i) => createFrame(a.doc, { makeType: "ad", presetId: "ad-square", x: 4000 + i * 1200, y: 0 }, U));
    await until(() => settled(a.provider) && cards(b.doc).length === 4 && frames(b.doc).length === 3, "B has the stack");

    // Same tick, before either update reaches the other peer: both peers send a different card to the front (both pick the
    // same key above the top card) and move frames in opposite directions.
    reorder(a.doc, ids[0]!, "front", U);
    reorder(b.doc, ids[1]!, "front", U);
    reorder(a.doc, fs[2]!, "back", U);
    reorder(b.doc, fs[0]!, "front", U);

    const srv = () => serverDoc(server, "n2a-race");
    await until(() => settled(a.provider) && settled(b.provider) && snapshot(a.doc) === snapshot(b.doc) && snapshot(b.doc) === snapshot(srv()), "A, B and the server agree");
    expect(cards(a.doc).slice(0, 2)).toEqual([ids[2], ids[3]]);
    expect(new Set(cards(a.doc).slice(2))).toEqual(new Set([ids[0], ids[1]]));
    expect([a.closed, b.closed]).toEqual([[], []]);
    // A tie two peers make is broken by id the same way everywhere; the next reorder through it rewrites the keys.
    console.info(`n2a race: ${dupes(a.doc)} tied key(s) left after the concurrent front moves`);
  });

  it("two peers converge when one runs the tied-key rewrite while the other reorders", async () => {
    const server = await start();
    const a = connect(server.port, "n2a-rewrite");
    const b = connect(server.port, "n2a-rewrite");
    await until(() => settled(a.provider) && settled(b.provider), "initial sync");
    const ids = [0, 1, 2, 3, 4].map((i) => ops.placeItem(a.doc, { itemId: `img-${i}`, itemKind: "image", x: i * 400, y: 0 }, U));
    const f = createFrame(a.doc, { makeType: "ad", presetId: "ad-square", x: 4000, y: 0 }, U);
    const t1 = addText(a.doc, { frameId: f, text: "One", width: 400, height: 80 }, U);
    const t2 = addText(a.doc, { frameId: f, text: "Two", width: 400, height: 80 }, U);
    tie(a.doc, ids[2]!, ids[1]!);
    await until(() => settled(a.provider) && snapshot(b.doc) === snapshot(a.doc), "B has the tie");

    // A steps card 0 forward into the tied gap (the rewrite of every top-level key); B, in the same tick, sends card 4 back
    // and a layer forward.
    reorder(a.doc, ids[0]!, "forward", U);
    expect(dupes(a.doc)).toBe(0);
    reorder(b.doc, ids[4]!, "back", U);
    reorderInFrame(b.doc, t1, "forward", U);

    const srv = () => serverDoc(server, "n2a-rewrite");
    await until(() => settled(a.provider) && settled(b.provider) && snapshot(a.doc) === snapshot(b.doc) && snapshot(b.doc) === snapshot(srv()), "A, B and the server agree");
    expect(frameChildren(a.doc, f).map((k) => k.id)).toEqual([t2, t1]);
    expect(new Set(cards(a.doc))).toEqual(new Set(ids));
    expect(frames(a.doc)).toEqual([f]);
    expect([a.closed, b.closed]).toEqual([[], []]);
    console.info(`n2a rewrite race: ${dupes(a.doc)} tied key(s) left; order ${cards(a.doc).map((id) => ids.indexOf(id)).join(",")}`);
  });
});
