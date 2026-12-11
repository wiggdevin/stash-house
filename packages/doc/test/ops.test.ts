import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { CANVAS_SPEC, CanvasItemNodeSchema, ITEM_KINDS } from "@stash/schema";
import {
  canvasDocName,
  createCanvasDoc,
  createUndoManager,
  duplicate,
  get,
  ops,
  partsOf,
  setItemParts,
  type OpOrigin,
} from "../src/index.ts";
import * as raw from "../src/ops.ts";

const ORIGINS: OpOrigin[] = ["local-user", "server", "agent:claude"];

/** Record every transaction's origin, and whether it changed anything. */
function recorder(doc: Y.Doc) {
  const seen: unknown[] = [];
  doc.on("afterTransaction", (t: Y.Transaction) => {
    if (t.changed.size) seen.push(t.origin);
  });
  return seen;
}

/** Every node in the doc parses with the shared schema. */
function expectValid(doc: Y.Doc) {
  for (const n of ops.listItemNodes(doc)) expect(() => CanvasItemNodeSchema.parse(n)).not.toThrow();
}

const kit = (doc: Y.Doc, origin: OpOrigin = "local-user") =>
  ops.placeItem(
    doc,
    {
      itemId: "refero-style-linear",
      itemKind: "design-kit",
      x: 0,
      y: 0,
      cache: { title: "Linear", cover: "/media/library/packets/refero-styles/linear/cover.png", width: 1600, height: 1000, colors: ["#5e6ad2"] },
      parts: ["palette", "prompt", "typefaces[0]", "assets[0]", "assets[1]"],
    },
    origin,
  );

describe("placeItem", () => {
  it.each(ORIGINS)("writes one node in one transaction with origin %s", (origin) => {
    const doc = createCanvasDoc();
    const seen = recorder(doc);
    const id = ops.placeItem(doc, { itemId: "savee-abc", itemKind: "image", x: 10, y: 20, cache: { title: "Poster", cover: null, width: 800, height: 1000 } }, origin);
    expect(seen).toEqual([origin]);
    const [n] = ops.listItemNodes(doc);
    expect(n).toMatchObject({ id, type: "item", itemId: "savee-abc", itemKind: "image", part: null, display: "card", left: 10, top: 20, detachedFrom: null });
    // card size: longest edge 320, aspect kept
    expect(n!.width).toBe(256);
    expect(n!.height).toBe(320);
    expectValid(doc);
  });

  it("uses each kind's default display and stores no payload beyond cache", () => {
    const doc = createCanvasDoc();
    for (const kind of ITEM_KINDS) ops.placeItem(doc, { itemId: `i-${kind}`, itemKind: kind, x: 0, y: 0 }, "local-user");
    const nodes = ops.listItemNodes(doc);
    expect(nodes).toHaveLength(ITEM_KINDS.length);
    for (const n of nodes) {
      expect(n.display).toBe(CANVAS_SPEC[n.itemKind].defaultDisplay);
      expect(n).not.toHaveProperty("payload");
    }
    expectValid(doc);
  });

  it("rejects bad origins, kinds and parents without writing", () => {
    const doc = createCanvasDoc();
    const seen = recorder(doc);
    expect(() => ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, "browser" as OpOrigin)).toThrow(/invalid origin/);
    expect(() => ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, "agent:" as OpOrigin)).toThrow(/invalid origin/);
    expect(() => ops.placeItem(doc, { itemId: "x", itemKind: "nope" as never, x: 0, y: 0 }, "local-user")).toThrow(/unknown item kind/);
    expect(() => ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0, parentId: "missing" }, "local-user")).toThrow(/not found/);
    expect(seen).toEqual([]);
    expect(ops.listItemNodes(doc)).toHaveLength(0);
  });
});

describe("moveNodes / resizeNode", () => {
  it.each(ORIGINS)("moves with origin %s and skips locked nodes", (origin) => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, "server");
    const seen = recorder(doc);
    ops.moveNodes(doc, [a], 5, -7, origin);
    expect(seen).toEqual([origin]);
    expect(get<{ left: number; top: number }>(doc, "artboards", a)).toMatchObject({ left: 5, top: -7 });
  });

  it("moves an item's attached parts with it", () => {
    const doc = createCanvasDoc();
    const k = kit(doc);
    const parts = ops.explode(doc, k, "local-user");
    const before = parts.map((p) => get<{ left: number }>(doc, "artboards", p)!.left);
    ops.moveNodes(doc, [k], 100, 0, "local-user");
    expect(parts.map((p) => get<{ left: number }>(doc, "artboards", p)!.left)).toEqual(before.map((l) => l + 100));
  });

  it.each(ORIGINS)("resizes with origin %s, keeping the centre", (origin) => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 40, y: 50 }, "server");
    const seen = recorder(doc);
    ops.resizeNode(doc, a, 400, 300, origin);
    expect(seen).toEqual([origin]);
    expect(get(doc, "artboards", a)).toMatchObject({ left: 40, top: 50, width: 400, height: 300 });
    expect(() => ops.resizeNode(doc, a, 0, 10, origin)).toThrow();
    expect(() => ops.resizeNode(doc, "missing", 10, 10, origin)).toThrow(/not found/);
    expectValid(doc);
  });
});

describe("setView", () => {
  it.each(ORIGINS)("writes allowed flat view keys with origin %s", (origin) => {
    const doc = createCanvasDoc();
    const v = ops.placeItem(doc, { itemId: "v", itemKind: "video", x: 0, y: 0 }, "server");
    const seen = recorder(doc);
    ops.setView(doc, v, { viewTrimIn: 1.5, viewLoop: true }, origin);
    expect(seen).toEqual([origin]);
    expect(get(doc, "artboards", v)).toMatchObject({ viewTrimIn: 1.5, viewLoop: true });
    // undefined removes a key
    ops.setView(doc, v, { viewLoop: undefined }, origin);
    expect(get(doc, "artboards", v)).not.toHaveProperty("viewLoop");
    expectValid(doc);
  });

  it("rejects keys outside CANVAS_SPEC[kind].viewKeys, malformed keys and non-JSON values", () => {
    const doc = createCanvasDoc();
    const img = ops.placeItem(doc, { itemId: "i", itemKind: "image", x: 0, y: 0 }, "local-user");
    const font = ops.placeItem(doc, { itemId: "f", itemKind: "font-family", x: 0, y: 0 }, "local-user");
    const seen = recorder(doc);
    expect(() => ops.setView(doc, img, { viewTrimIn: 1 }, "local-user")).toThrow(/not allowed for image/);
    expect(() => ops.setView(doc, img, { viewcrop: 1 } as never, "local-user")).toThrow(/not a view key/);
    expect(() => ops.setView(doc, img, { title: "x" } as never, "local-user")).toThrow(/not a view key/);
    expect(() => ops.setView(doc, font, { viewFontSize: Number.NaN }, "local-user")).toThrow(/finite/);
    expect(() => ops.setView(doc, font, { viewSampleText: () => 1 }, "local-user")).toThrow(/JSON/);
    expect(() => ops.setView(doc, img, {}, "local-user")).toThrow(/empty/);
    expect(() => ops.setView(doc, img, { viewCrop: { x: 0 } }, "nobody" as OpOrigin)).toThrow(/invalid origin/);
    expect(seen).toEqual([]);
    ops.setView(doc, font, { viewSampleText: "Hamburgefonstiv", viewAxes: { wght: 600 } }, "agent:claude");
    expect(get(doc, "artboards", font)).toMatchObject({ viewSampleText: "Hamburgefonstiv", viewAxes: { wght: 600 } });
  });

  it("validates every kind against its own key list", () => {
    const doc = createCanvasDoc();
    for (const kind of ITEM_KINDS) {
      const id = ops.placeItem(doc, { itemId: kind, itemKind: kind, x: 0, y: 0 }, "local-user");
      for (const key of CANVAS_SPEC[kind].viewKeys) expect(() => ops.setView(doc, id, { [key]: 1 }, "local-user")).not.toThrow();
      expect(() => ops.setView(doc, id, { viewNotAKey: 1 }, "local-user")).toThrow();
    }
  });

  it("two peers editing different view keys of one node both win", () => {
    const a = createCanvasDoc();
    const b = createCanvasDoc();
    const id = ops.placeItem(a, { itemId: "v", itemKind: "video", x: 0, y: 0 }, "local-user");
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    ops.setView(a, id, { viewTrimIn: 2 }, "local-user");
    ops.setView(b, id, { viewTrimOut: 9 }, "agent:bot");
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(get(a, "artboards", id)).toMatchObject({ viewTrimIn: 2, viewTrimOut: 9 });
    expect(get(b, "artboards", id)).toMatchObject({ viewTrimIn: 2, viewTrimOut: 9 });
  });
});

describe("setDisplay", () => {
  it.each(ORIGINS)("switches card and sheet with origin %s", (origin) => {
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, cache: { title: "a", cover: null, width: 800, height: 1000 } }, "server");
    const seen = recorder(doc);
    ops.setDisplay(doc, id, "sheet", origin);
    expect(seen).toEqual([origin]);
    expect(get(doc, "artboards", id)).toMatchObject({ display: "sheet", width: 480, height: 600 });
    ops.setDisplay(doc, id, "card", origin);
    expect(get(doc, "artboards", id)).toMatchObject({ display: "card", width: 256, height: 320 });
    expect(() => ops.setDisplay(doc, id, "huge" as never, origin)).toThrow();
    expectValid(doc);
  });
});

describe("explode", () => {
  it.each(ORIGINS)("explodes a design kit into one part node per part with origin %s", (origin) => {
    const doc = createCanvasDoc();
    const k = kit(doc);
    const seen = recorder(doc);
    const parts = ops.explode(doc, k, origin);
    expect(seen).toEqual([origin]);
    expect(parts).toHaveLength(5);
    const nodes = partsOf(doc, k);
    expect(nodes.map((n) => n.part)).toEqual(["palette", "prompt", "typefaces[0]", "assets[0]", "assets[1]"]);
    for (const n of nodes) {
      expect(n).toMatchObject({ itemId: "refero-style-linear", itemKind: "design-kit", parentId: k, detachedFrom: null, display: "card" });
      // parts sit to the right of the source and do not overlap it
      expect(n.left - n.width / 2).toBeGreaterThan(160);
    }
    expectValid(doc);
    // exploding again creates nothing new
    expect(ops.explode(doc, k, origin)).toEqual(parts);
    expect(ops.listItemNodes(doc)).toHaveLength(6);
  });

  it("explodes brand guidelines and site templates, refuses other kinds and nodes without parts", () => {
    const doc = createCanvasDoc();
    const bg = ops.placeItem(doc, { itemId: "bg", itemKind: "brand-guideline", x: 0, y: 0, parts: ["palette", "pages[0]"] }, "local-user");
    const st = ops.placeItem(doc, { itemId: "st", itemKind: "site-template", x: 0, y: 0, parts: ["prompt"] }, "local-user");
    expect(ops.explode(doc, bg, "local-user")).toHaveLength(2);
    expect(ops.explode(doc, st, "local-user")).toHaveLength(1);
    const img = ops.placeItem(doc, { itemId: "img", itemKind: "image", x: 0, y: 0, parts: ["palette"] }, "local-user");
    expect(() => ops.explode(doc, img, "local-user")).toThrow(/not explodable/);
    const bare = ops.placeItem(doc, { itemId: "bare", itemKind: "design-kit", x: 0, y: 0 }, "local-user");
    expect(() => ops.explode(doc, bare, "local-user")).toThrow(/no parts/);
    setItemParts(doc, bare, ["palette", "bad part!"], "server");
    expect(ops.explode(doc, bare, "local-user")).toHaveLength(1);
  });

  it("deleting the source takes attached parts with it", () => {
    const doc = createCanvasDoc();
    const k = kit(doc);
    ops.explode(doc, k, "local-user");
    ops.deleteNodes(doc, [k], "local-user");
    expect(ops.listItemNodes(doc)).toHaveLength(0);
  });
});

describe("detach", () => {
  it.each(ORIGINS)("sets detachedFrom to the source node with origin %s", (origin) => {
    const doc = createCanvasDoc();
    const k = kit(doc);
    const [palette] = ops.explode(doc, k, "local-user");
    const seen = recorder(doc);
    // The detached copy lives under a new id (canvas audit B04): the part's id is Explode's stable one.
    const copy = ops.detach(doc, palette!, origin);
    expect(seen).toEqual([origin]);
    expect(copy).not.toBe(palette);
    expect(get(doc, "artboards", palette!)).toBeUndefined();
    expect(get(doc, "artboards", copy)).toMatchObject({ detachedFrom: k, parentId: null, part: "palette", itemId: "refero-style-linear" });
    expectValid(doc);
    // a detached part no longer moves or deletes with the source
    const before = get<{ left: number }>(doc, "artboards", copy)!.left;
    ops.moveNodes(doc, [k], 50, 0, "local-user");
    expect(get<{ left: number }>(doc, "artboards", copy)!.left).toBe(before);
    ops.deleteNodes(doc, [k], "local-user");
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([copy]);
  });

  it("refuses non-detachable parts, whole items and double detach", () => {
    const doc = createCanvasDoc();
    const k = kit(doc);
    const ids = ops.explode(doc, k, "local-user");
    const typeface = ids[2]!;
    const seen = recorder(doc);
    expect(() => ops.detach(doc, typeface, "local-user")).toThrow(/not detachable/);
    expect(() => ops.detach(doc, k, "local-user")).toThrow(/not a part/);
    expect(seen).toEqual([]);
    const copy = ops.detach(doc, ids[1]!, "agent:claude");
    expect(() => ops.detach(doc, copy, "agent:claude")).toThrow(/already detached/);
  });
});

describe("deleteNodes / listItemNodes", () => {
  it.each(ORIGINS)("deletes with origin %s", (origin) => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, "server");
    const b = ops.placeItem(doc, { itemId: "b", itemKind: "link", x: 0, y: 0 }, "server");
    const seen = recorder(doc);
    ops.deleteNodes(doc, [a], origin);
    expect(seen).toEqual([origin]);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([b]);
  });

  it("lists back to front and reads no writes", () => {
    const doc = createCanvasDoc();
    const ids = ["a", "b", "c"].map((i) => ops.placeItem(doc, { itemId: i, itemKind: "image", x: 0, y: 0 }, "local-user"));
    const seen = recorder(doc);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual(ids);
    expect(seen).toEqual([]);
  });
});

describe("doc", () => {
  it("names docs project:<id>", () => {
    expect(canvasDocName("personal","abc")).toBe("workspace:personal:project:abc");
  });

  it("undo reverts only the tracked origin", () => {
    const doc = createCanvasDoc();
    const um = createUndoManager(doc, "local-user");
    const mine = ops.placeItem(doc, { itemId: "mine", itemKind: "image", x: 0, y: 0 }, "local-user");
    um.stopCapturing();
    const agents = ops.placeItem(doc, { itemId: "theirs", itemKind: "image", x: 0, y: 0 }, "agent:claude");
    um.undo();
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([agents]);
    expect(mine).not.toBe(agents);
  });

  it("duplicate keeps the item reference and gets a new id", () => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, "local-user");
    const [copy] = duplicate(doc, [a], "local-user");
    expect(get(doc, "artboards", copy!)).toMatchObject({ itemId: "a", left: 50, top: 50 });
    expectValid(doc);
  });
});

describe("review fixes", () => {
  it("reorder repairs tied orderIndex keys instead of throwing", () => {
    const doc = createCanvasDoc();
    const a = kit(doc);
    const b = kit(doc);
    const c = kit(doc);
    // Two offline peers minted the same key for b and c.
    const key = get<{ orderIndex: string }>(doc, "artboards", b)!.orderIndex;
    doc.transact(() => {
      const m = doc.getMap("artboards").get(c) as Y.Map<unknown>;
      m.set("orderIndex", key);
    }, "local-user");
    expect(() => raw.reorder(doc, a, "forward", "local-user")).not.toThrow();
    const keys = raw.topLevel(doc).map((n) => n.orderIndex);
    expect(new Set(keys).size).toBe(keys.length);
    expect(raw.topLevel(doc)[1]!.id).toBe(a);
  });

  it("setBounds leaves a locked node alone", () => {
    const doc = createCanvasDoc();
    const id = kit(doc);
    const before = get<{ left: number; width: number }>(doc, "artboards", id)!;
    raw.setLocked(doc, [id], true, "local-user");
    raw.setBounds(doc, id, { left: before.left + 50, width: before.width + 50 }, "local-user");
    const after = get<{ left: number; width: number }>(doc, "artboards", id)!;
    expect(after.left).toBe(before.left);
    expect(after.width).toBe(before.width);
  });
});
