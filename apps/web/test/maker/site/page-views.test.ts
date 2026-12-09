// @vitest-environment node
/**
 * S3a-2a page-view frames are never a source and never an owner: readSiteFrames and the canvas converter ignore them
 * (decision 7), a drop onto one lands beside it (decision 8), and the PNG export refuses one (decision 10).
 */
import { LOCAL, createCanvasDoc, createFrame, getFrame, showSitePages } from "@stash/doc";
import { WORLD_LIMIT, type Make } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { exportMake } from "@/library/server/export/make-export";
import { siteFramesOf } from "@/maker/site/canvas-read";
import { siteSpecFromFrames } from "@/maker/site/from-canvas";
import { VIEW_DROP_OFFSET, frameDropTarget } from "@/maker/site/page-view";
import { frame, text } from "./canvas-golden-frames";

const MAKE = "m_" + "a".repeat(32);
const PAGES = [
  { path: "index", title: "Home" },
  { path: "programs", title: "Programs" },
  { path: "contact", title: "Contact" },
];

function siteWithViews() {
  const doc = createCanvasDoc();
  const owner = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Gym", x: 0, y: 0, makeId: MAKE }, "local-user");
  const views = showSitePages(doc, owner, PAGES, "local-user");
  return { doc, owner, views };
}

describe("a page view is never a build source (decision 7)", () => {
  it("siteFramesOf (readSiteFrames) returns the owner only", () => {
    const { doc, owner } = siteWithViews();
    expect(siteFramesOf(doc, { id: MAKE, frameId: owner }).map((f) => f.frame.id)).toEqual([owner]);
  });

  it("the canvas converter gives the same spec with or without a view frame", () => {
    const frames = [
      { frame: frame("hero", 0, 450, { name: "Hero" }), children: [text("t1", "hero", 360, 90, 72, "Big title")] },
      { frame: frame("about", 1, 450, { name: "About us" }), children: [text("t4", "about", 720, 450, 48, "About")] },
    ];
    const view = { frame: frame("v", 0, 2000, { name: "Programs", makeId: MAKE, sitePage: "programs" } as never), children: [] };
    expect(siteSpecFromFrames({ title: "Studio", frames: [...frames, view] })).toEqual(siteSpecFromFrames({ title: "Studio", frames }));
  });

  it("a canvas of views alone has no source frames", () => {
    const view = { frame: frame("v", 0, 450, { makeId: MAKE, sitePage: "programs" } as never), children: [] };
    expect(() => siteSpecFromFrames({ title: "Studio", frames: [view] })).toThrow(/no site frames/);
  });
});

describe("a drop onto a page view lands beside it (decision 8)", () => {
  it("over a view: a canvas point right of the view, never the view as a frame target", () => {
    const { doc, owner, views } = siteWithViews();
    const v = getFrame(doc, views[0]!)!;
    const t = frameDropTarget(doc, { x: v.left, y: v.top });
    expect(t).not.toBeNull();
    expect("frame" in t!).toBe(false);
    if ("beside" in t!) {
      expect(t.beside.x).toBeGreaterThan(v.left + v.width / 2);
      expect(t.beside.y).toBe(v.top);
    }
    // The owner still takes layers.
    const o = getFrame(doc, owner)!;
    expect(frameDropTarget(doc, { x: o.left, y: o.top })).toEqual({ frame: o, at: { x: o.left, y: o.top } });
    // Empty canvas: no target.
    expect(frameDropTarget(doc, { x: -50_000, y: 0 })).toBeNull();
  });
});

describe("a drop beside a page view stays in the world (fix batch W5)", () => {
  it("a view at the right edge of the world: the item lands left of it, inside the world", () => {
    const doc = createCanvasDoc();
    const w = 1440;
    const id = createFrame(doc, { makeType: "site", width: w, height: 900, x: WORLD_LIMIT - w / 2 - 10, y: 0, makeId: MAKE, sitePage: "programs" }, LOCAL);
    const v = getFrame(doc, id)!;
    const t = frameDropTarget(doc, { x: v.left, y: v.top });
    expect(t && "beside" in t).toBe(true);
    if (t && "beside" in t) {
      expect(t.beside.x + VIEW_DROP_OFFSET).toBeLessThanOrEqual(WORLD_LIMIT);
      expect(t.beside.x - VIEW_DROP_OFFSET).toBeGreaterThanOrEqual(-WORLD_LIMIT);
      expect(t.beside.x < v.left - v.width / 2 || t.beside.x > v.left + v.width / 2).toBe(true);
    }
  });
});

describe("the generic PNG export refuses a page view (decision 10)", () => {
  it("refuses with a message instead of a blank frame, before any render", async () => {
    const { doc, owner, views } = siteWithViews();
    const make = { id: MAKE, canvasId: "c", frameId: owner, makeType: "site" } as Make;
    let rendered = false;
    const run = exportMake({} as never, make, { format: "png", frameId: views[0]! } as never, "http://x", {
      makes: { get: () => null } as never,
      read: async () => ({ frame: getFrame(doc, views[0]!)!, children: [] }) as never,
      render: (async () => {
        rendered = true;
        throw new Error("rendered");
      }) as never,
    });
    await expect(run).rejects.toThrow(/page view/);
    expect(rendered).toBe(false);
  });
});
