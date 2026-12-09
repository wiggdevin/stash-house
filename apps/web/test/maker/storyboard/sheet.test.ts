/** Storyboard contact sheet (S1): grid geometry, the page and the export output name. */
import { createCanvasDoc, createFrame, LOCAL, getFrame, setShot, setStyle } from "@stash/doc";
import { EXPORT_LIMITS, isSheetOutput, type Make } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { SHEET, sheetGeometry, sheetHtml } from "@/maker/storyboard/sheet";
import { sheetSpec } from "@/maker/storyboard/server/sheet-export";

function shots(n: number) {
  const doc = createCanvasDoc();
  return Array.from({ length: n }, (_, i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2000, y: 0 }, LOCAL);
    setShot(doc, id, { shotCaption: `Shot <${i + 1}>`, shotDurationS: i + 1, shotType: "close" }, LOCAL);
    setStyle(doc, [id], { background: `#00000${i}` }, LOCAL);
    return { frame: getFrame(doc, id)!, children: [] };
  });
}

describe("sheetGeometry", () => {
  it("6 shots at 3 columns is a 3 x 2 grid of 16:9 cells", () => {
    const g = sheetGeometry({ n: 6, columns: 3, aspect: 1080 / 1920, showCaptions: true });
    expect([g.columns, g.rows, g.cellW, g.cellH]).toEqual([3, 2, 640, 360]);
    expect(g.cells[0]).toEqual({ x: SHEET.pad, y: SHEET.pad + SHEET.headerH, w: 640, h: 360 });
    expect(g.cells[4]!.x).toBe(SHEET.pad + 640 + SHEET.gap);
    expect(g.cells[4]!.y).toBe(SHEET.pad + SHEET.headerH + 360 + SHEET.captionH + SHEET.gap);
    expect(g.width).toBe(SHEET.pad * 2 + 3 * 640 + 2 * SHEET.gap);
  });
  it("keeps both page edges inside the export cap", () => {
    for (const scale of [1, 2]) {
      const g = sheetGeometry({ n: 24, columns: 6, aspect: 1920 / 1080, showCaptions: true, scale });
      expect(g.width * scale).toBeLessThanOrEqual(EXPORT_LIMITS.maxEdgePx);
      expect(g.height * scale).toBeLessThanOrEqual(EXPORT_LIMITS.maxEdgePx);
    }
  });
  it("fewer shots than columns uses fewer columns", () => {
    expect(sheetGeometry({ n: 2, columns: 3, aspect: 1, showCaptions: false }).columns).toBe(2);
  });
});

describe("sheetHtml", () => {
  it("draws every shot in order with number, escaped caption, labels and duration, and no scripts", () => {
    const frames = shots(3);
    const html = sheetHtml({ title: "Night <run>", frames, spec: { columns: 3, showCaptions: true }, fonts: new Map() });
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("Night &lt;run&gt;");
    expect(html).toContain("Shot &lt;2&gt;");
    expect(html).toContain("Close-up · Static");
    expect(html).toContain("3 shots · 6 s");
    expect(html.indexOf('data-shot="1"')).toBeLessThan(html.indexOf('data-shot="3"'));
    expect(html).toContain(`data-frame="${frames[0]!.frame.id}"`);
    expect(html).toContain("transform:scale(0.333");
  });
});

describe("sheetSpec", () => {
  it("defaults to 3 columns with captions", () => {
    expect(sheetSpec({ spec: null } as unknown as Make)).toEqual({ columns: 3, showCaptions: true });
    expect(sheetSpec({ spec: { columns: 9 } } as unknown as Make)).toEqual({ columns: 3, showCaptions: true });
  });
  it("names outputs so make-save reads them as the sheet", () => {
    expect(isSheetOutput({ media: { root: "store", path: "makes/m/sheet-2026-1x.png" } } as never)).toBe(true);
  });
});
