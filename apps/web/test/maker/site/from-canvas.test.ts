// @vitest-environment node
/** Canvas frames -> SiteSpec (Maker-D), and the classes it writes compile under Tailwind with no inline styles. */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSite } from "@stash/maker/site";
import type { FrameNode, NativeNode } from "@stash/schema";
import { siteSpecFromFrames, SiteFromCanvasError } from "@/maker/site/from-canvas";

const placed = { scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, orderIndex: "a0" };
const frame = (id: string, page: number, top: number, extra: Partial<FrameNode> = {}): FrameNode =>
  ({ ...placed, id, name: id, type: "frame", parentId: null, makeType: "site", presetId: "site-desktop", left: 720, top, width: 1440, height: 900, background: "#F4F1EA", makeId: null, page, ...extra }) as FrameNode;
// Node centres in world units; the frame centre is (720, top).
const text = (id: string, parentId: string, cx: number, cy: number, fontSize: number, t: string, extra: Record<string, unknown> = {}): NativeNode =>
  ({ ...placed, id, name: id, parentId, type: "text", left: cx, top: cy, width: 720, height: 90, text: t, fontFamily: "Inter", fontItemId: null, fontSize, fontWeight: 600, fontStyle: "normal", lineHeight: 1.1, letterSpacing: 0, color: "#151515", align: "left", ...extra }) as NativeNode;

describe("siteSpecFromFrames", () => {
  const hero = frame("hero", 0, 450);
  const second = frame("story", 0, 1500, { name: "Story" });
  const about = frame("about", 1, 450, { name: "About us" });
  const frames = [
    { frame: second, children: [text("t3", "story", 720, 1500, 32, "Our story")] },
    {
      frame: hero,
      children: [
        text("t2", "hero", 720, 600, 18, "Body <b>copy</b>", { orderIndex: "a2" }),
        text("t1", "hero", 360 + 0, 45 + 45, 72, "Big title", { orderIndex: "a1", fontItemId: "font-a" }),
        { ...placed, id: "l1", name: "Photo", parentId: "hero", type: "layer", left: 1080, top: 450, width: 720, height: 900, itemId: "lib-1", itemKind: "image", part: "assets[0]", media: { root: "library", path: "x.jpg" }, mediaKind: "image", fit: "cover", role: null, radius: 24, orderIndex: "a3" } as NativeNode,
        { ...placed, id: "w1", name: "Swatch", parentId: "hero", type: "swatch", left: 100, top: 800, width: 80, height: 80, hex: "#C8553D", label: "Accent", swatchRole: null, orderIndex: "a4" } as NativeNode,
      ],
    },
    { frame: about, children: [text("t4", "about", 720, 450, 48, "About", { fontItemId: "font-b" })] },
    { frame: frame("ad", 0, 9000, { makeType: "ad" }), children: [] },
  ];

  it("refuses a frame whose section would pass the spec's size cap, with a message (audit #138)", () => {
    const many = Array.from({ length: 150 }, (_, i) => text(`m${i}`, "hero", 720, 450, 18, "x".repeat(400)));
    expect(() => siteSpecFromFrames({ title: "Studio", frames: [{ frame: hero, children: many }] })).toThrow(SiteFromCanvasError);
  });

  it("makes one page per frame page, one section per frame, ordered top to bottom", () => {
    const spec = siteSpecFromFrames({ title: "Studio", frames });
    expect(spec.pages.map((p) => p.path)).toEqual(["index", "page-1"]);
    expect(spec.pages[0]!.sections.map((s) => s.name)).toEqual(["hero", "Story"]);
    expect(spec.pages[1]!.title).toBe("About us");
    expect(spec.fontItemIds).toEqual(["font-a", "font-b"]);
    expect(spec.palette).toEqual(["#c8553d"]);
  });

  it("places children in percent, sizes text in cqw, picks heading levels and escapes text", () => {
    const html = siteSpecFromFrames({ title: "Studio", frames }).pages[0]!.sections[0]!.html;
    expect(html).toContain("aspect-[1440/900]");
    expect(html).toContain("[container-type:inline-size]");
    expect(html).toContain("bg-[#f4f1ea]");
    expect(html).toMatch(/<h1 class="absolute left-\[0%\] top-\[5%\] w-\[50%\] h-\[10%\] m-0 font-f1 text-\[length:5cqw\]/);
    expect(html).toContain("Body &lt;b&gt;copy&lt;/b&gt;</p>");
    expect(html).toContain('<img class="absolute left-[50%] top-[0%] w-[50%] h-[100%] object-cover rounded-[1.667cqw]" src="stash:lib-1#assets[0]" alt="Photo">');
    expect(html.indexOf("Big title")).toBeLessThan(html.indexOf("Body"));
    expect(html).not.toContain("style=");
    const second = siteSpecFromFrames({ title: "Studio", frames }).pages[1]!.sections[0]!.html;
    expect(second).toContain("<h1 ");
  });

  it("refuses a make with no site frames", () => {
    expect(() => siteSpecFromFrames({ title: "x", frames: [{ frame: frame("ad", 0, 0, { makeType: "ad" }), children: [] }] })).toThrow(SiteFromCanvasError);
  });

  it("compiles every class it writes", async () => {
    const spec = siteSpecFromFrames({ title: "Studio", frames: frames.map((f) => ({ ...f, children: f.children.filter((c) => c.type !== "layer") })) });
    const out = mkdtempSync(join(tmpdir(), "site-canvas-"));
    await buildSite({ spec, outDir: join(out, "r1"), mediaDir: join(out, "media"), resolveMedia: () => null, fonts: [], defaultFont: null });
    const css = readFileSync(join(out, "r1", "styles.css"), "utf8");
    for (const needle of ["aspect-ratio: 1440/900", "container-type: inline-size", "font-size: 5cqw", "left: 0%", "top: 5%", "background-color: #f4f1ea", "color: #151515", "border-radius: 1.111cqw"]) {
      expect(css, needle).toContain(needle);
    }
  });
});
