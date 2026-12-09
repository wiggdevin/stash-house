/**
 * S3a-2a page-view frames in the document (brief decisions 1, 2, 3, 6 and 8): a page view is an ordinary site frame
 * with the site make's `makeId` and a `sitePage` path. It is presentation only: it takes no layers, a copy of it is
 * a plain frame, and "Show all pages" makes the missing ones in one local undo step.
 */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { FrameNodeSchema, WORLD_LIMIT } from "@stash/schema";
import {
  addShape,
  addText,
  copyNodes,
  createCanvasDoc,
  createFrame,
  createUndoManager,
  duplicate,
  entityProblem,
  getFrame,
  isSitePageView,
  listFrames,
  paste,
  remove,
  setFrameMake,
  setParent,
  showSitePages,
  updateProblem,
} from "../src/index.ts";

const U = "local-user" as const;
const MAKE = `m_${"a".repeat(32)}`;
const PAGES = [
  { path: "index", title: "Home" },
  { path: "programs", title: "Programs" },
  { path: "contact", title: "Contact" },
];

function siteDoc() {
  const doc = createCanvasDoc();
  const owner = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: MAKE }, U);
  return { doc, owner };
}

function views(doc: Y.Doc) {
  return listFrames(doc).filter((f) => isSitePageView(f));
}

describe("page-view frames: the field (decision 1)", () => {
  it("parses an optional canonical page path and refuses anything else", () => {
    const { doc, owner } = siteDoc();
    const f = getFrame(doc, owner)!;
    expect(FrameNodeSchema.safeParse({ ...f, sitePage: "programs" }).success).toBe(true);
    expect(FrameNodeSchema.safeParse({ ...f, sitePage: "Programs" }).success).toBe(false);
    expect(FrameNodeSchema.safeParse({ ...f, sitePage: "../x" }).success).toBe(false);
    expect(entityProblem("artboards", f.id, { ...f, sitePage: "bad page" })).toMatch(/sitePage/);
  });

  it("isSitePageView: a site frame with a sitePage, with or without a makeId (an old client's copy fails closed)", () => {
    const { doc, owner } = siteDoc();
    const f = getFrame(doc, owner)!;
    expect(isSitePageView(f)).toBe(false);
    expect(isSitePageView({ ...f, sitePage: "contact" })).toBe(true);
    expect(isSitePageView({ ...f, makeId: null, sitePage: "contact" })).toBe(true);
    expect(isSitePageView({ ...f, makeType: "ad", sitePage: "contact" })).toBe(false);
  });
});

describe("Show all pages (decision 2)", () => {
  it("makes one view per other page, right of the owner, at its size, named by the page title; a second press makes none", () => {
    const { doc, owner } = siteDoc();
    const o = getFrame(doc, owner)!;
    const made = showSitePages(doc, owner, PAGES, U);
    expect(made).toHaveLength(2);
    const vs = views(doc);
    expect(vs.map((v) => [v.sitePage, v.name, v.makeId, v.width, v.height, v.makeType])).toEqual([
      ["programs", "Programs", MAKE, o.width, o.height, "site"],
      ["contact", "Contact", MAKE, o.width, o.height, "site"],
    ]);
    for (const v of vs) {
      expect(v.left - v.width / 2).toBeGreaterThan(o.left + o.width / 2);
      expect(v.top).toBe(o.top);
    }
    // They do not overlap each other.
    expect(vs[1]!.left - vs[0]!.left).toBeGreaterThanOrEqual(o.width);
    expect(showSitePages(doc, owner, PAGES, U)).toEqual([]);
    expect(views(doc)).toHaveLength(2);
  });

  it("skips obstacles to the right and stays inside the world", () => {
    const { doc, owner } = siteDoc();
    const o = getFrame(doc, owner)!;
    const block = createFrame(doc, { makeType: "ad", presetId: "custom", width: 600, height: 600, x: o.left + o.width / 2 + 400, y: 0 }, U);
    showSitePages(doc, owner, PAGES, U);
    const b = getFrame(doc, block)!;
    for (const v of views(doc)) {
      const clear = v.left - v.width / 2 >= b.left + b.width / 2 || v.left + v.width / 2 <= b.left - b.width / 2;
      expect(clear).toBe(true);
      expect(Math.abs(v.left) + v.width / 2).toBeLessThanOrEqual(WORLD_LIMIT);
    }
  });

  it("refuses when a view would leave the world, and writes nothing", () => {
    const doc = createCanvasDoc();
    const owner = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: WORLD_LIMIT - 2000, y: 0, makeId: MAKE }, U);
    expect(() => showSitePages(doc, owner, PAGES, U)).toThrow(/room/);
    expect(views(doc)).toHaveLength(0);
  });

  it("checks the full box of every view against the world on all four sides (fix batch W5)", () => {
    for (const y of [WORLD_LIMIT - 100, -WORLD_LIMIT + 100]) {
      const doc = createCanvasDoc();
      const owner = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y, makeId: MAKE }, U);
      expect(() => showSitePages(doc, owner, PAGES, U)).toThrow(/room/);
      expect(views(doc)).toHaveLength(0);
    }
  });

  it("counts a view another client made for the same path, and never makes a third", () => {
    const { doc, owner } = siteDoc();
    showSitePages(doc, owner, PAGES, U);
    // A peer made its own Contact view at the same moment: both stay.
    createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 9000, y: 9000, makeId: MAKE, sitePage: "contact" }, U);
    expect(showSitePages(doc, owner, PAGES, U)).toEqual([]);
    expect(views(doc).filter((v) => v.sitePage === "contact")).toHaveLength(2);
  });

  it("refuses a page view, a frame without a make and a frame that is not a site frame as the owner", () => {
    const { doc, owner } = siteDoc();
    const [v] = showSitePages(doc, owner, PAGES, U);
    expect(() => showSitePages(doc, v!, PAGES, U)).toThrow(/page view/);
    const bare = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 5000 }, U);
    expect(() => showSitePages(doc, bare, PAGES, U)).toThrow(/no site/);
  });

  it("one local undo step removes every view it made; the owner stays", () => {
    const { doc, owner } = siteDoc();
    const um = createUndoManager(doc, U);
    um.stopCapturing();
    showSitePages(doc, owner, PAGES, U);
    expect(views(doc)).toHaveLength(2);
    um.undo();
    expect(views(doc)).toHaveLength(0);
    expect(getFrame(doc, owner)).not.toBeNull();
  });
});

describe("a view is never rebound (fix batch B1)", () => {
  it("setFrameMake refuses a page view and writes nothing; an ordinary frame still links", () => {
    const { doc, owner } = siteDoc();
    showSitePages(doc, owner, PAGES, U);
    const view = views(doc)[0]!;
    const other = `m_${"b".repeat(32)}`;
    expect(() => setFrameMake(doc, view.id, other, U)).toThrow(/page view/);
    expect(getFrame(doc, view.id)!.makeId).toBe(MAKE);
    const plain = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 4000 }, U);
    setFrameMake(doc, plain, other, U);
    expect(getFrame(doc, plain)!.makeId).toBe(other);
  });
});

describe("copies and lifecycle (decision 3)", () => {
  it("duplicate clears sitePage together with makeId", () => {
    const { doc, owner } = siteDoc();
    const [v] = showSitePages(doc, owner, PAGES, U);
    const [copy] = duplicate(doc, [v!], U);
    const c = getFrame(doc, copy!)!;
    expect(c.makeId).toBeNull();
    expect("sitePage" in c).toBe(false);
    expect(isSitePageView(c)).toBe(false);
  });

  it("paste clears sitePage together with makeId", () => {
    const { doc, owner } = siteDoc();
    const [v] = showSitePages(doc, owner, PAGES, U);
    const [copy] = paste(doc, copyNodes(doc, [v!]), 100, 100, U);
    const c = getFrame(doc, copy!)!;
    expect(c.makeId).toBeNull();
    expect("sitePage" in c).toBe(false);
  });

  it("delete of a view removes only that frame", () => {
    const { doc, owner } = siteDoc();
    const [v] = showSitePages(doc, owner, PAGES, U);
    remove(doc, [v!], U);
    expect(getFrame(doc, v!)).toBeNull();
    expect(getFrame(doc, owner)?.makeId).toBe(MAKE);
  });
});

describe("a page view takes no layers (decision 8)", () => {
  it("insertion into a view is refused and writes nothing", () => {
    const { doc, owner } = siteDoc();
    const [v] = showSitePages(doc, owner, PAGES, U);
    expect(() => addText(doc, { frameId: v!, text: "Hi", width: 100, height: 20 }, U)).toThrow(/page view/);
    expect(() => addShape(doc, { frameId: v!, shape: "rect", width: 10, height: 10 }, U)).toThrow(/page view/);
    expect(listFrames(doc)).toHaveLength(3);
  });

  it("reparenting a layer into a view is refused", () => {
    const { doc, owner } = siteDoc();
    const [v] = showSitePages(doc, owner, PAGES, U);
    const src = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 5000 }, U);
    const t = addText(doc, { frameId: src, text: "Hi", width: 100, height: 20 }, U);
    expect(() => setParent(doc, [t], v!, U)).toThrow(/page view/);
  });

  it("the sync check refuses a peer's layer inside a view", () => {
    const server = createCanvasDoc();
    const { doc, owner } = siteDoc();
    const [v] = showSitePages(doc, owner, PAGES, U);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    const before = Y.encodeStateVector(peer);
    const raw = new Y.Map<unknown>();
    const fields = {
      id: "t1",
      type: "text",
      name: "t",
      orderIndex: "a0",
      parentId: v!,
      left: 0,
      top: 0,
      width: 10,
      height: 10,
      scaleX: 1,
      scaleY: 1,
      angle: 0,
      visible: true,
      locked: false,
      text: "x",
      fontFamily: "Inter",
      fontItemId: null,
      fontSize: 16,
      fontWeight: 400,
      fontStyle: "normal",
      lineHeight: 1.2,
      letterSpacing: 0,
      align: "left",
      color: "#000000",
    };
    peer.transact(() => {
      for (const [k, val] of Object.entries(fields)) raw.set(k, val);
      peer.getMap("artboards").set("t1", raw);
    });
    expect(updateProblem(server, Y.encodeStateAsUpdate(peer, before))).toMatch(/page view/);
  });
});

describe("the sync check on a frame that becomes a view (fix batch B4)", () => {
  // A peer's edit of an existing frame, checked by the server against its copy.
  function peerEdit(build: (doc: Y.Doc) => string, edit: (m: Y.Map<unknown>) => void) {
    const doc = createCanvasDoc();
    const id = build(doc);
    const server = createCanvasDoc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    const before = Y.encodeStateVector(peer);
    peer.transact(() => edit(peer.getMap<Y.Map<unknown>>("artboards").get(id)!));
    return updateProblem(server, Y.encodeStateAsUpdate(peer, before));
  }

  it("refuses a sitePage on a site frame that already holds layers", () => {
    const problem = peerEdit(
      (doc) => {
        const f = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, U);
        addText(doc, { frameId: f, text: "Hi", width: 100, height: 20 }, U);
        return f;
      },
      (m) => m.set("sitePage", "programs"),
    );
    expect(problem).toMatch(/page view/);
  });

  it("refuses a sitePage on a frame that is not a site frame, and a view whose makeType changes", () => {
    expect(peerEdit((doc) => createFrame(doc, { makeType: "clip", width: 640, height: 360, x: 0, y: 0 }, U), (m) => m.set("sitePage", "programs"))).toMatch(/sitePage/);
    expect(
      peerEdit(
        (doc) => {
          const { owner } = { owner: createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, U) };
          return showSitePages(doc, owner, PAGES, U)[0]!;
        },
        (m) => m.set("makeType", "clip"),
      ),
    ).toMatch(/sitePage/);
  });

  it("still lets a peer make an empty site frame a view, and rename a view", () => {
    expect(peerEdit((doc) => createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, U), (m) => m.set("sitePage", "programs"))).toBeNull();
    expect(
      peerEdit(
        (doc) => showSitePages(doc, createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, U), PAGES, U)[0]!,
        (m) => m.set("name", "Renamed"),
      ),
    ).toBeNull();
  });
});

describe("older clients (decision 6)", () => {
  it("a client whose schema has no sitePage keeps the field through read and write (catchall)", () => {
    const { doc, owner } = siteDoc();
    const [v] = showSitePages(doc, owner, PAGES, U);
    // An older client's frame schema: the same object without the field, still with the catchall.
    const OldFrame = FrameNodeSchema.omit({ sitePage: true } as never);
    const read = OldFrame.parse(getFrame(doc, v!));
    expect((read as Record<string, unknown>).sitePage).toBe("programs");
    // It writes a plain field (a rename, a move) through the map: the frame keeps its page and stays valid.
    const m = doc.getMap<Y.Map<unknown>>("artboards").get(v!)!;
    doc.transact(() => {
      m.set("name", "Renamed");
      m.set("left", m.get("left") as number + 10);
    }, U);
    const after = getFrame(doc, v!)!;
    expect(after.sitePage).toBe("programs");
    expect(entityProblem("artboards", v!, after)).toBeNull();
  });
});
