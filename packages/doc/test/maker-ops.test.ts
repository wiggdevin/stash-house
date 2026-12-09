/**
 * Maker layer core (integrator): frames and native nodes in `artboards`, their structure rules in the sync check, and
 * the existing ops (move, remove, duplicate, setParent, copy/paste) treating a frame and its layers as one unit.
 * Maker-A adds behaviour tests for the editing UI ops in its own files.
 */
import { generateNKeysBetween } from "fractional-indexing";
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addLayer,
  layerBindingProblem,
  layerMediaOptions,
  layerSourceFor,
  addShape,
  addSwatch,
  addText,
  applyPalette,
  layoutFrame,
  reorderInFrame,
  copyNodes,
  createCanvasDoc,
  createFrame,
  createSection,
  duplicate,
  entityProblem,
  frameChildren,
  listFrames,
  listItemNodes,
  moveBy,
  paste,
  placeItem,
  remove,
  setLocked,
  setParent,
  setStyle,
  updateProblem,
} from "../src/index.ts";

const U = "local-user" as const;
const A = "agent:chat" as const;

function adFrame(doc: Y.Doc, origin: typeof U | typeof A = U) {
  return createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 540, y: 675 }, origin);
}

describe("frames", () => {
  it("take the preset size and refuse a preset of another make type", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    expect(listFrames(doc)[0]).toMatchObject({ id: f, width: 1080, height: 1350, makeType: "ad", presetId: "ad-portrait", makeId: null });
    expect(() => createFrame(doc, { makeType: "clip", presetId: "ad-square", x: 0, y: 0 }, U)).toThrow(/preset/);
    expect(() => createFrame(doc, { makeType: "board", x: 0, y: 0 }, U)).toThrow(/width and height/);
    expect(listItemNodes(doc)).toHaveLength(0);
  });

  it("an agent frame carries createdBy; a person's does not", () => {
    const doc = createCanvasDoc();
    expect(listFrames(doc).length).toBe(0);
    const a = adFrame(doc, A);
    const u = adFrame(doc, U);
    const byId = Object.fromEntries(listFrames(doc).map((f) => [f.id, f]));
    expect(byId[a]!.createdBy).toBe(A);
    expect(byId[u]!.createdBy).toBeUndefined();
  });
});

describe("native nodes", () => {
  it("convert frame-local px to world centres", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc); // top-left at (0,0)
    const t = addText(doc, { frameId: f, text: "Hello", x: 100, y: 200, width: 400, height: 60, style: { fontSize: 64, color: "#0e0e0e" } }, U);
    const [node] = frameChildren(doc, f);
    expect(node).toMatchObject({ id: t, type: "text", left: 300, top: 230, fontSize: 64, color: "#0e0e0e", parentId: f });
  });

  it("refuse a style key of another node type and a missing frame", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    expect(() => addText(doc, { frameId: f, text: "x", width: 10, height: 10, style: { fill: "#ffffff" } }, U)).toThrow(/fill/);
    expect(() => addShape(doc, { frameId: "nope", shape: "rect", width: 10, height: 10 }, U)).toThrow(/not found/);
  });

  it("setStyle patches valid keys and skips locked nodes", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    const s = addShape(doc, { frameId: f, shape: "rect", width: 100, height: 100 }, U);
    expect(setStyle(doc, [s], { fill: "#ff0000", radius: 12 }, U)).toEqual([s]);
    expect(frameChildren(doc, f)[0]).toMatchObject({ fill: "#ff0000", radius: 12 });
    expect(() => setStyle(doc, [s], { fontSize: 20 }, U)).toThrow(/fontSize/);
  });

  it("moves a locked layer with its frame, and a locked frame stays (audit 2026-12-09)", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    const sw = addSwatch(doc, { frameId: f, hex: "#fdfdfd", width: 80, height: 80 }, U);
    setLocked(doc, [sw], true, U);
    const before = frameChildren(doc, f)[0]!.left;
    moveBy(doc, [f], 10, 0, U);
    expect(frameChildren(doc, f)[0]!.left).toBe(before + 10);
    moveBy(doc, [sw], 10, 0, U);
    expect(frameChildren(doc, f)[0]!.left).toBe(before + 10);
    setLocked(doc, [f], true, U);
    moveBy(doc, [f], 10, 0, U);
    expect(listFrames(doc)[0]!.left).toBe(550);
  });

  it("moves a selected locked layer with its selected frame regardless of selection order", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    const sw = addSwatch(doc, { frameId: f, hex: "#fdfdfd", width: 80, height: 80 }, U);
    setLocked(doc, [sw], true, U);
    const before = frameChildren(doc, f)[0]!.left;
    moveBy(doc, [sw, f], 10, 0, U);
    expect(frameChildren(doc, f)[0]!.left).toBe(before + 10);
    moveBy(doc, [f, sw], 10, 0, U);
    expect(frameChildren(doc, f)[0]!.left).toBe(before + 20);
  });

  it("move, duplicate, remove and copy/paste with their frame", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    addSwatch(doc, { frameId: f, hex: "#fdfdfd", width: 80, height: 80 }, U);
    addLayer(doc, { frameId: f, itemId: "u_1", itemKind: "image", media: { root: "store", path: "uploads/u_1.png" }, mediaKind: "image", width: 1080, height: 1350, role: "background" }, U);
    moveBy(doc, [f], 10, 0, U);
    expect(frameChildren(doc, f).every((n) => n.left > 10)).toBe(true);
    const [copy] = duplicate(doc, [f], U);
    expect(frameChildren(doc, copy!)).toHaveLength(2);
    const clip = copyNodes(doc, [f]);
    expect(clip.artboards).toHaveLength(3);
    const pasted = paste(doc, clip, 2000, 0, U);
    expect(pasted).toHaveLength(3);
    remove(doc, [f], U);
    expect(doc.getMap("artboards").size).toBe(6);
    // A layer copied without its frame has nowhere to go.
    const lone = copyNodes(doc, [frameChildren(doc, copy!)[0]!.id]);
    expect(paste(doc, lone, 0, 0, U)).toEqual([]);
  });

  it("setParent keeps layers in frames and frames out of frames", () => {
    const doc = createCanvasDoc();
    const f1 = adFrame(doc);
    const f2 = adFrame(doc);
    const t = addText(doc, { frameId: f1, text: "x", width: 10, height: 10 }, U);
    expect(setParent(doc, [t], f2, U)).toEqual([t]);
    expect(() => setParent(doc, [t], null, U)).toThrow(/must be a frame/);
    expect(() => setParent(doc, [f1], f2, U)).toThrow(/cannot go inside a frame/);
    const sec = createSection(doc, { left: 0, top: 0 }, U);
    expect(setParent(doc, [f1], sec, U)).toEqual([f1]);
    const item = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    expect(() => setParent(doc, [item], f1, U)).toThrow(/cannot go inside a frame/);
    expect(() => placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, parentId: f1 }, U)).toThrow(/inside a frame/);
  });
});

describe("sync check for maker nodes", () => {
  const peerUpdate = (server: Y.Doc, fn: (peer: Y.Doc) => void): Uint8Array => {
    const peer = createCanvasDoc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    const sv = Y.encodeStateVector(peer);
    fn(peer);
    return Y.encodeStateAsUpdate(peer, sv);
  };

  it("passes a frame with a text node and refuses an orphan layer or a bad style", () => {
    const server = createCanvasDoc();
    expect(updateProblem(server, peerUpdate(server, (p) => {
      const f = adFrame(p);
      addText(p, { frameId: f, text: "Hi", width: 100, height: 40 }, U);
    }))).toBeNull();
    Y.applyUpdate(server, peerUpdate(server, (p) => adFrame(p)));
    const fid = listFrames(server)[0]!.id;
    const raw = (fields: Record<string, unknown>) =>
      peerUpdate(server, (p) => p.transact(() => {
        const m = new Y.Map<unknown>();
        for (const [k, v] of Object.entries(fields)) m.set(k, v);
        p.getMap("artboards").set(fields.id as string, m);
      }));
    const shape = { id: "s1", type: "shape", name: "s", orderIndex: "a1", left: 0, top: 0, width: 10, height: 10, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, shape: "rect", fill: null, stroke: null, strokeWidth: 0, radius: 0 };
    expect(updateProblem(server, raw({ ...shape, parentId: fid }))).toBeNull();
    expect(updateProblem(server, raw({ ...shape, parentId: "nope" }))).toMatch(/must be a frame/);
    expect(updateProblem(server, raw({ ...shape, parentId: fid, fill: "red" }))).toMatch(/fill/);
    // audit 2026-12-09 #65: a key the next insert could not build on is refused.
    expect(updateProblem(server, raw({ ...shape, parentId: fid, orderIndex: "not a key!" }))).toMatch(/ordering key/);
    // audit 2026-12-09: a plain object that parses is still refused (readers need a Y.Map).
    const plain = peerUpdate(server, (p) => p.getMap("artboards").set("s2", { ...shape, id: "s2", parentId: fid }));
    expect(updateProblem(server, plain)).toMatch(/not a Y.Map/);
  });

  it("refuses an update that takes a frame past its child limit, merged from two peers (audit 2026-12-09 #63, #66)", () => {
    const server = createCanvasDoc();
    Y.applyUpdate(server, peerUpdate(server, (p) => adFrame(p)));
    const fid = listFrames(server)[0]!.id;
    const keys = generateNKeysBetween(null, null, 401);
    const fill = (n: number) => peerUpdate(server, (p) => p.transact(() => {
      for (let i = 0; i < n; i++) {
        const m = new Y.Map<unknown>();
        const f = { id: `k${i}-${n}`, type: "shape", name: "s", orderIndex: keys[i]!, left: 0, top: 0, width: 10, height: 10, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, shape: "rect", fill: null, stroke: null, strokeWidth: 0, radius: 0, parentId: fid };
        for (const [k, v] of Object.entries(f)) m.set(k, v);
        p.getMap("artboards").set(f.id, m);
      }
    }));
    expect(updateProblem(server, fill(400))).toBeNull();
    expect(updateProblem(server, fill(401))).toMatch(/at most 400/);
  });

  it("refuses deleting a frame while its layers stay, but passes remove(), which takes them along (audit 2026-12-09)", () => {
    const server = createCanvasDoc();
    Y.applyUpdate(server, peerUpdate(server, (p) => {
      const f = adFrame(p);
      addText(p, { frameId: f, text: "Hi", width: 100, height: 40 }, U);
    }));
    const fid = listFrames(server)[0]!.id;
    expect(updateProblem(server, peerUpdate(server, (p) => p.getMap("artboards").delete(fid)))).toMatch(/must be a frame/);
    expect(updateProblem(server, peerUpdate(server, (p) => remove(p, [fid], U)))).toBeNull();
  });

  it("entityProblem knows every maker type and still refuses unknown ones", () => {
    expect(entityProblem("artboards", "x", { id: "x", type: "poster" })).toMatch(/unknown node type/);
    expect(entityProblem("artboards", "x", { id: "x", type: "toString" })).toMatch(/unknown node type/); // audit 2026-12-09
    expect(entityProblem("artboards", "x", { id: "x", type: "frame" })).toMatch(/artboards\/x/);
  });
});

describe("agent authority over maker nodes", () => {
  it("agentEditRefusal covers frames and native nodes: own or selected only, never locked", async () => {
    const { agentEditRefusal } = await import("../src/index.ts");
    const doc = createCanvasDoc();
    const A = "agent:chat.c1" as const;
    const B = "agent:chat.c2" as const;
    const userFrame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    const agentFrame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 2000, y: 0 }, A);
    const agentText = addText(doc, { frameId: agentFrame, width: 300, height: 60, text: "Hi" }, A);
    expect(agentEditRefusal(doc, agentFrame, A, [])).toBeNull();
    expect(agentEditRefusal(doc, agentText, A, [])).toBeNull();
    expect(agentEditRefusal(doc, agentText, B, [])).toMatch(/not made by this agent/);
    expect(agentEditRefusal(doc, userFrame, A, [])).toMatch(/not made by this agent/);
    expect(agentEditRefusal(doc, userFrame, A, [userFrame])).toBeNull();
    (doc.getMap("artboards").get(agentText) as Y.Map<unknown>).set("locked", true);
    expect(agentEditRefusal(doc, agentText, A, [agentText])).toMatch(/locked/);
  });
});

describe("a layer is bound to its item (audit 2026-12-09 #77)", () => {
  const item = {
    id: "img-1",
    kind: "image" as const,
    title: "Photo",
    cover: { media: { root: "library" as const, path: "media/cover.jpg" }, width: 10, height: 10 },
    assets: [{ kind: "video", media: { root: "library", path: "media/clip.mp4" }, poster: { root: "library", path: "media/clip.jpg" } }],
    payload: { media: { root: "library", path: "media/a.jpg" }, width: 100, height: 50 },
  } as never;
  const other = { ...(item as object), id: "img-2", payload: { media: { root: "library", path: "media/b.jpg" }, width: 1, height: 1 } } as never;
  const layer = { itemId: "img-1", itemKind: "image" as const, part: null, media: { root: "library" as const, path: "media/a.jpg" }, mediaKind: "image" as const };

  it("offers only the item's own media for the whole item and for a part", () => {
    expect(layerMediaOptions(item, null)).toEqual([
      { media: { root: "library", path: "media/a.jpg" }, mediaKind: "image" },
      { media: { root: "library", path: "media/cover.jpg" }, mediaKind: "image" },
    ]);
    expect(layerMediaOptions(item, "assets[0]")).toEqual([
      { media: { root: "library", path: "media/clip.mp4" }, mediaKind: "video" },
      { media: { root: "library", path: "media/clip.jpg" }, mediaKind: "image" },
    ]);
    expect(typeof layerMediaOptions(item, "payload")).toBe("string");
  });

  it("passes the media the item gives and refuses another item's media, a wrong kind or a missing item", () => {
    expect(layerBindingProblem(layer, item)).toBeNull();
    expect(layerBindingProblem({ ...layer, part: "cover", media: { root: "library", path: "media/cover.jpg" } }, item)).toBeNull();
    expect(layerBindingProblem({ ...layer, media: { root: "library", path: "media/b.jpg" } }, item)).toMatch(/not the media of item img-1/);
    expect(layerBindingProblem({ ...layer, mediaKind: "video" }, item)).toMatch(/not the media/);
    expect(layerBindingProblem({ ...layer, itemKind: "video" }, item)).toMatch(/is a video, the item is a image/);
    expect(layerBindingProblem(layer, other)).toMatch(/names img-1 but the item is img-2/);
    expect(layerBindingProblem(layer, null)).toMatch(/was not found/);
  });

  it("addLayer with an item refuses media the item does not have, and layerSourceFor output always passes", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    const src = layerSourceFor(item as never) as unknown as { part: string | null; media: never; mediaKind: "image" | "video" };
    expect(() => addLayer(doc, { frameId: f, width: 10, height: 10, itemId: "img-1", itemKind: "image", media: { root: "library", path: "media/b.jpg" }, mediaKind: "image", item: item as never }, U)).toThrow(/not the media/);
    expect(frameChildren(doc, f)).toHaveLength(0);
    addLayer(doc, { frameId: f, width: 10, height: 10, itemId: "img-1", itemKind: "image", part: src.part, media: src.media, mediaKind: src.mediaKind, item: item as never }, U);
    expect(frameChildren(doc, f)).toHaveLength(1);
  });

  it("the node schema refuses a media path that leaves its root", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    for (const path of ["../secret.jpg", "/etc/passwd", "a/../../b.jpg", "a//b.jpg", "a\\b.jpg"]) {
      expect(() => addLayer(doc, { frameId: f, width: 10, height: 10, itemId: "x", itemKind: "image", media: { root: "library", path }, mediaKind: "image" }, U)).toThrow();
    }
  });

  describe("in the sync check", () => {
    const peerUpdate = (server: Y.Doc, fn: (peer: Y.Doc) => void): Uint8Array => {
      const peer = createCanvasDoc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
      const sv = Y.encodeStateVector(peer);
      fn(peer);
      return Y.encodeStateAsUpdate(peer, sv);
    };
    const resolveItem = (id: string) => (id === "img-1" ? (item as never) : null);
    const addBound = (p: Y.Doc, frameId: string, media: { root: "library"; path: string }, itemId = "img-1") =>
      addLayer(p, { frameId, width: 10, height: 10, itemId, itemKind: "image", media, mediaKind: "image" }, U);

    it("refuses a new layer whose media is not the item's, an unknown item, and a resolver that throws", () => {
      const server = createCanvasDoc();
      Y.applyUpdate(server, peerUpdate(server, (p) => adFrame(p)));
      const fid = listFrames(server)[0]!.id;
      const good = peerUpdate(server, (p) => addBound(p, fid, { root: "library", path: "media/a.jpg" }));
      expect(updateProblem(server, good, { resolveItem })).toBeNull();
      const swapped = peerUpdate(server, (p) => addBound(p, fid, { root: "library", path: "media/b.jpg" }));
      expect(updateProblem(server, swapped, { resolveItem })).toMatch(/not the media of item img-1/);
      const unknown = peerUpdate(server, (p) => addBound(p, fid, { root: "library", path: "media/a.jpg" }, "ghost"));
      expect(updateProblem(server, unknown, { resolveItem })).toMatch(/ghost was not found/);
      expect(updateProblem(server, good, { resolveItem: () => { throw new Error("db down"); } })).toMatch(/could not be read/);
    });

    it("tolerates a layer already on the canvas (old nodes) but refuses re-pointing it", () => {
      const server = createCanvasDoc();
      Y.applyUpdate(server, peerUpdate(server, (p) => {
        const f = adFrame(p);
        addBound(p, f, { root: "library", path: "media/legacy-not-in-item.jpg" });
      }));
      const layerId = frameChildren(server, listFrames(server)[0]!.id)[0]!.id;
      // an unrelated change to the old layer's neighbour or the layer's position is not a new binding
      const moved = peerUpdate(server, (p) => moveBy(p, [layerId], 5, 5, U));
      expect(updateProblem(server, moved, { resolveItem })).toBeNull();
      const repointed = peerUpdate(server, (p) => p.transact(() => (p.getMap("artboards").get(layerId) as Y.Map<unknown>).set("media", { root: "library", path: "media/b.jpg" })));
      expect(updateProblem(server, repointed, { resolveItem })).toMatch(/not the media/);
    });
  });
});

describe("edit ops write all or nothing (audit 2026-12-09 #67 #68 #69 #160 #161)", () => {
  it("setStyle with one bad id patches nothing", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    const t = addText(doc, { frameId: f, text: "Hi", width: 200, height: 60 }, U);
    expect(() => setStyle(doc, [t, "missing"], { color: "#112233" }, U)).toThrow(/not a frame/);
    expect(frameChildren(doc, f).find((n) => n.id === t)).toMatchObject({ color: expect.not.stringMatching(/^#112233$/i) });
  });

  it("layoutFrame and applyPalette refuse a locked frame and reorderInFrame refuses a locked layer", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    const a = addShape(doc, { frameId: f, shape: "rect", width: 100, height: 100 }, U);
    const b = addShape(doc, { frameId: f, shape: "rect", width: 100, height: 100 }, U);
    setLocked(doc, [b], true, U);
    expect(() => reorderInFrame(doc, b, "back", U)).toThrow(/locked/);
    setLocked(doc, [f], true, U);
    expect(() => layoutFrame(doc, f, "grid", {}, U)).toThrow(/locked/);
    expect(() => applyPalette(doc, f, ["#101010", "#f0f0f0"], {}, U)).toThrow(/locked/);
    expect(a).toBeTruthy();
  });

  it("applyPalette checks the colours and room before writing anything", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    const t = addText(doc, { frameId: f, text: "Hi", width: 200, height: 60 }, U);
    const before = JSON.stringify(frameChildren(doc, f));
    expect(() => applyPalette(doc, f, ["#101010", "not-a-colour"], { addSwatches: true }, U)).toThrow();
    expect(JSON.stringify(frameChildren(doc, f))).toBe(before);
    expect(t).toBeTruthy();
  });

  it("applyPalette is idempotent for the same palette and frame: a second apply adds no swatches (review 1z W10)", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    addText(doc, { frameId: f, text: "Hi", width: 200, height: 60 }, U);
    const palette = ["#0E0E0E", "#FDFDFD", "#E11D48"];
    const first = applyPalette(doc, f, palette, { addSwatches: true }, U);
    expect(first.added).toHaveLength(3);
    const after = JSON.stringify(frameChildren(doc, f));
    const again = applyPalette(doc, f, palette.map((h) => h.toLowerCase()), { addSwatches: true }, U);
    expect(again.added).toEqual([]);
    expect(JSON.stringify(frameChildren(doc, f))).toBe(after);
    // A different palette still adds the swatches it does not share.
    const other = applyPalette(doc, f, ["#0E0E0E", "#22C55E"], { addSwatches: true }, U);
    expect(other.added).toHaveLength(1);
    expect(frameChildren(doc, f).filter((n) => n.type === "swatch")).toHaveLength(4);
  });

  it("reorderInFrame moves a layer backward past a tied key instead of sending it to the front", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    const ids = [1, 2, 3].map(() => addShape(doc, { frameId: f, shape: "rect", width: 50, height: 50 }, U));
    // Force a tie between the first two layers, as two offline peers would.
    const m = doc.getMap("artboards") as Y.Map<Y.Map<unknown>>;
    const k = m.get(ids[0]!)!.get("orderIndex");
    doc.transact(() => m.get(ids[1]!)!.set("orderIndex", k));
    reorderInFrame(doc, ids[2]!, "backward", U);
    const order = frameChildren(doc, f).map((n) => n.id);
    expect(order.indexOf(ids[2]!)).toBeLessThan(order.length - 1);
  });
});

describe("local ops stay inside what the sync gate accepts (audit 2026-12-09 #159)", () => {
  it("remove leaves a locked node, duplicate caps the name and does not copy a layer twice", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc);
    const a = addShape(doc, { frameId: f, shape: "rect", width: 50, height: 50 }, U);
    setLocked(doc, [a], true, U);
    remove(doc, [a], U);
    expect(frameChildren(doc, f).map((n) => n.id)).toContain(a);
    setLocked(doc, [a], false, U);
    const copies = duplicate(doc, [f, a], U);
    expect(copies).toHaveLength(1);
    expect(frameChildren(doc, f)).toHaveLength(1);
    const long = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "n".repeat(200) } as never, U);
    const [c] = duplicate(doc, [long], U);
    expect(listFrames(doc).find((x) => x.id === c)!.name.length).toBeLessThanOrEqual(200);
  });
});
