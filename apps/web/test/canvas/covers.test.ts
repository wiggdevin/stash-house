// @vitest-environment node
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as data from "@stash/data";
import { addLayer, canvasDocName, createCanvasDoc, createFrame, LOCAL, placeItem, setNodeTransform, setVisible } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { canvasCards } from "@/canvas/server/covers";
import { setupGoogleWorkspace } from "../auth/harness";

let store: data.Store, db: DatabaseSync, doc: Y.Doc;
beforeEach(() => {
  const { ownerId } = setupGoogleWorkspace("canvas-covers");
  store = data.getStore({ workspaceId: "personal", userId: ownerId });
  db = new DatabaseSync(data.canvasDbPath());
  doc = createCanvasDoc();
});
afterEach(() => {
  db.close();
  doc.destroy();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function save(id: string, update = Y.encodeStateAsUpdate(doc)) {
  store.registerCanvas(id, id);
  db.prepare("INSERT INTO doc_updates(name, workspace_id, canvas_id, data, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(canvasDocName("personal", id), "personal", id, update, Date.now());
}
const url = (name: string) => `/w/personal/media/store/${name}.jpg`;
function picture(id: string, name = id) {
  store.putItem({ ...FIXTURES.image, id, cover: { media: { root: "store", path: `${name}.jpg` }, width: 300, height: 300 } });
}
function place(itemId: string, width = 100, x = 0, y = 0, part: string | null = null) {
  return placeItem(doc, { itemId, itemKind: "image", x, y, width, height: 100, part, cache: { cover: "/media/store/stale.jpg" } }, LOCAL);
}
const covers = (id: string) => canvasCards(store).find((c) => c.id === id)?.covers;

it("ranks by absolute scaled area, top, left and node id, skipping hidden, missing and duplicate pictures", () => {
  for (const id of ["large", "top", "left", "a", "b", "last", "overflow", "hidden"]) picture(id);
  picture("same-url", "large");
  setVisible(doc, [place("hidden", 700)], false, LOCAL);
  place("gone", 600);
  place("same-url", 210);
  place("large", 200);
  place("overflow", 30);
  place("last", 50);
  const a = place("a"), b = place("b");
  place("left", 100, -10);
  place("top", 100, 20, -10);
  setNodeTransform(doc, place("large", 60), { scaleX: -2, scaleY: 2 }, LOCAL);
  save("order");
  expect(covers("order")).toEqual(["large", "top", "left", ...(a < b ? ["a", "b"] : ["b", "a"]), "last"].map(url));
  expect(store.listCanvasSummaries()[0]).not.toHaveProperty("covers");
});

it("resolves asset parts and fills remaining spaces with visible frame layers through their current items", () => {
  const kit = FIXTURES["design-kit"];
  store.putItem({ ...kit, id: "kit", payload: { ...kit.payload, members: [] }, assets: [{
    label: "Photo", role: "photo", kind: "image", media: { root: "store", path: "part.jpg" },
    poster: null, width: 100, height: 100, durationS: null, sourceUrl: null, chapterStart: null, tags: [],
  }] });
  place("kit", 50, 0, 0, "assets[0]");
  for (const id of ["palette", "hidden", "video", "photo", "other"]) picture(id);
  place("palette", 40, 0, 0, "palette");
  const frame = () => createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
  const shown = frame(), hidden = frame();
  const layer = (itemId: string, width: number, frameId = shown) => addLayer(doc, {
    frameId, itemId, itemKind: "image", width, height: 300, mediaKind: itemId === "video" ? "video" : "image",
    media: { root: "store", path: "stale.jpg" },
  }, LOCAL);
  layer("other", 700, hidden);
  setVisible(doc, [hidden, layer("hidden", 600)], false, LOCAL);
  layer("gone", 500);
  layer("palette", 400);
  layer("photo", 200);
  layer("video", 300);
  save("layers");
  expect(covers("layers")).toEqual(["part", "palette", "video", "photo"].map(url));
});

it("reuses only IDs across visits, rechecks access, and invalidates after append and same-count replacement", () => {
  const reads = vi.spyOn(data, "readStoredCanvasRows");
  picture("first");
  place("first");
  save("cached");
  expect(covers("cached")).toEqual([url("first")]);
  picture("first", "changed");
  expect(covers("cached")).toEqual([url("changed")]);
  store.deleteItem("first");
  expect(covers("cached")).toEqual([]);
  expect(reads).toHaveBeenCalledTimes(1);
  const vector = Y.encodeStateVector(doc);
  picture("second");
  place("second");
  save("cached", Y.encodeStateAsUpdate(doc, vector));
  expect(covers("cached")).toEqual([url("second")]);
  db.exec("DELETE FROM doc_updates");
  save("cached");
  expect(covers("cached")).toEqual([url("second")]);
  db.exec("DELETE FROM doc_updates");
  picture("third");
  place("third", 200);
  save("cached");
  expect(covers("cached")).toEqual([url("third"), url("second")]);
  expect(reads).toHaveBeenCalledTimes(4);
});

it("isolates corrupt, oversized and empty documents from a healthy neighbor", () => {
  picture("good");
  place("good");
  save("good");
  save("bad", Uint8Array.of(255));
  save("huge");
  store.registerCanvas("empty", "Empty");
  const read = data.readStoredCanvasRows;
  vi.spyOn(data, "readStoredCanvasRows").mockImplementation((name, ws, id) =>
    read(name, ws, id, id === "huge" ? { maxBytes: 1 } : {}));
  expect(Object.fromEntries(canvasCards(store).map((c) => [c.id, c.covers]))).toEqual({
    good: [url("good")], bad: [], huge: [], empty: [],
  });
});

it("keeps the list usable without creating a missing canvas database", () => {
  store.registerCanvas("missing", "Missing");
  const missing = `${process.env.STASH_CANVAS_DB}.absent`;
  vi.stubEnv("STASH_CANVAS_DB", missing);
  expect(covers("missing")).toEqual([]);
  expect(existsSync(missing)).toBe(false);
});
