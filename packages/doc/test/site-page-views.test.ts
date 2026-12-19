import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { FrameNodeSchema, WORLD_LIMIT } from "@stash/schema";
import {
  addShape, addText, createCanvasDoc, createFrame, createUndoManager, duplicate, entityProblem,
  getFrame, isSitePageView, listFrames, remove, setFrameMake, setParent, showSitePages,
} from "../src/index.ts";
import { arts, gateOf, U } from "./helpers.ts";

const MAKE = `m_${"a".repeat(32)}`;
const PAGES = [{ path: "index", title: "Home" }, { path: "programs", title: "Programs" }, { path: "contact", title: "Contact" }];
const siteDoc = () => {
  const doc = createCanvasDoc();
  return { doc, owner: createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: MAKE }, U) };
};
const views = (doc: Y.Doc) => listFrames(doc).filter(isSitePageView);

describe("site page-view frames", () => {
  it("validates sitePage format, fails closed without makeId, and preserves field for older catchall schemas", () => {
    const { doc, owner } = siteDoc(), f = getFrame(doc, owner)!;
    expect(FrameNodeSchema.safeParse({ ...f, sitePage: "programs" }).success).toBe(true);
    expect(FrameNodeSchema.safeParse({ ...f, sitePage: "Programs" }).success).toBe(false);
    expect(FrameNodeSchema.safeParse({ ...f, sitePage: "../x" }).success).toBe(false);
    expect(entityProblem("artboards", f.id, { ...f, sitePage: "bad page" })).toMatch(/sitePage/);
    expect(isSitePageView(f)).toBe(false);
    expect(isSitePageView({ ...f, sitePage: "contact" })).toBe(true);
    expect(isSitePageView({ ...f, makeId: null, sitePage: "contact" })).toBe(true);
    expect(isSitePageView({ ...f, makeType: "ad", sitePage: "contact" })).toBe(false);
    const [v] = showSitePages(doc, owner, PAGES, U);
    const OldFrame = FrameNodeSchema.omit({ sitePage: true } as never);
    expect((OldFrame.parse(getFrame(doc, v!)) as Record<string, unknown>).sitePage).toBe("programs");
    doc.transact(() => { const m = arts(doc).get(v!)!; m.set("name", "Renamed"); m.set("left", (m.get("left") as number) + 10); }, U);
    expect(getFrame(doc, v!)!.sitePage).toBe("programs");
    expect(entityProblem("artboards", v!, getFrame(doc, v!)!)).toBeNull();
  });
  it("showSitePages lays out views, skips obstacles & existing views, respects world bounds & undo", () => {
    const { doc, owner } = siteDoc(), o = getFrame(doc, owner)!;
    const um = createUndoManager(doc, U);
    um.stopCapturing();
    expect(showSitePages(doc, owner, PAGES, U)).toHaveLength(2);
    const vs = views(doc);
    expect(vs.map((v) => [v.sitePage, v.name, v.makeId, v.width, v.height, v.makeType])).toEqual([
      ["programs", "Programs", MAKE, o.width, o.height, "site"],
      ["contact", "Contact", MAKE, o.width, o.height, "site"],
    ]);
    for (const v of vs) { expect(v.left - v.width / 2).toBeGreaterThan(o.left + o.width / 2); expect(v.top).toBe(o.top); }
    expect(vs[1]!.left - vs[0]!.left).toBeGreaterThanOrEqual(o.width);
    expect(showSitePages(doc, owner, PAGES, U)).toEqual([]);
    um.stopCapturing();
    createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 9000, y: 9000, makeId: MAKE, sitePage: "contact" }, "server");
    expect(showSitePages(doc, owner, PAGES, U)).toEqual([]);
    um.undo();
    expect(views(doc)).toHaveLength(1);
    expect(getFrame(doc, owner)).not.toBeNull();
    const s2 = siteDoc(), o2 = getFrame(s2.doc, s2.owner)!;
    const block = getFrame(s2.doc, createFrame(s2.doc, { makeType: "ad", presetId: "custom", width: 600, height: 600, x: o2.left + o2.width / 2 + 400, y: 0 }, U))!;
    showSitePages(s2.doc, s2.owner, PAGES, U);
    for (const v of views(s2.doc)) {
      expect(v.left - v.width / 2 >= block.left + block.width / 2 || v.left + v.width / 2 <= block.left - block.width / 2).toBe(true);
      expect(Math.abs(v.left) + v.width / 2).toBeLessThanOrEqual(WORLD_LIMIT);
    }
    for (const [x, y] of [[WORLD_LIMIT - 2000, 0], [0, WORLD_LIMIT - 100], [0, -WORLD_LIMIT + 100]] as const) {
      const d = createCanvasDoc(), ow = createFrame(d, { makeType: "site", presetId: "site-desktop", x, y, makeId: MAKE }, U);
      expect(() => showSitePages(d, ow, PAGES, U)).toThrow(/room/);
      expect(views(d)).toHaveLength(0);
    }
  });
  it("refuses invalid owners, rebinding, layer insertion/reparenting, and clears sitePage on duplicate", () => {
    const { doc, owner } = siteDoc(), [v] = showSitePages(doc, owner, PAGES, U);
    const other = `m_${"b".repeat(32)}`;
    expect(() => showSitePages(doc, v!, PAGES, U)).toThrow(/page view/);
    const bare = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 5000 }, U);
    expect(() => showSitePages(doc, bare, PAGES, U)).toThrow(/no site/);
    expect(() => setFrameMake(doc, v!, other, U)).toThrow(/page view/);
    expect(getFrame(doc, v!)!.makeId).toBe(MAKE);
    setFrameMake(doc, bare, other, U);
    expect(getFrame(doc, bare)!.makeId).toBe(other);
    const [dup] = duplicate(doc, [v!], U), dc = getFrame(doc, dup!)!;
    expect(dc.makeId).toBeNull();
    expect("sitePage" in dc).toBe(false);
    expect(isSitePageView(dc)).toBe(false);
    expect(() => addText(doc, { frameId: v!, text: "Hi", width: 100, height: 20 }, U)).toThrow(/page view/);
    expect(() => addShape(doc, { frameId: v!, shape: "rect", width: 10, height: 10 }, U)).toThrow(/page view/);
    const t = addText(doc, { frameId: bare, text: "Hi", width: 100, height: 20 }, U);
    expect(() => setParent(doc, [t], v!, U)).toThrow(/page view/);
    remove(doc, [v!], U);
    expect(getFrame(doc, v!)).toBeNull();
    expect(getFrame(doc, owner)?.makeId).toBe(MAKE);
  });
  it("sync gate refuses layers in views, sitePage on non-site/non-empty frames, and allows empty views & renames", () => {
    const { doc, owner } = siteDoc(), [v] = showSitePages(doc, owner, PAGES, U);
    const rawText = {
      id: "t1", type: "text", name: "t", orderIndex: "a0", parentId: v!, left: 0, top: 0, width: 10, height: 10,
      scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, text: "x", fontFamily: "Inter", fontItemId: null,
      fontSize: 16, fontWeight: 400, fontStyle: "normal", lineHeight: 1.2, letterSpacing: 0, align: "left", color: "#000000",
    };
    expect(gateOf(doc, (p) => p.transact(() => {
      const m = new Y.Map<unknown>();
      for (const [k, val] of Object.entries(rawText)) m.set(k, val);
      p.getMap("artboards").set("t1", m);
    }))).toMatch(/page view/);
    expect(gateOf(doc, (p) => arts(p).get(v!)!.set("makeType", "clip"))).toMatch(/sitePage/);
    expect(gateOf(doc, (p) => arts(p).get(v!)!.set("name", "Renamed"))).toBeNull();
    const clip = createFrame(doc, { makeType: "clip", width: 640, height: 360, x: 0, y: 5000 }, U);
    expect(gateOf(doc, (p) => arts(p).get(clip)!.set("sitePage", "programs"))).toMatch(/sitePage/);
    const empty = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 9000, makeId: MAKE }, U);
    expect(gateOf(doc, (p) => arts(p).get(empty)!.set("sitePage", "programs"))).toBeNull();
    addText(doc, { frameId: empty, text: "Hi", width: 100, height: 20 }, U);
    expect(gateOf(doc, (p) => arts(p).get(empty)!.set("sitePage", "programs"))).toMatch(/page view/);
  });
});
