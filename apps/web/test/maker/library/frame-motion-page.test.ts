// @vitest-environment node
// The page a frame motion sheet is captured from (2026-12-13): the shared layout, the posed tiles and the route.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { addShape, addText, createFrame, LOCAL, setAnim, setTiming } from "@stash/doc";
import { snapshotFromDoc, type FrameSnapshot } from "@/library/server/export/frame-source";
import { poseCss } from "@/maker/node-css";
import { dropSnapshot, heldCount, holdSheetSnapshot, holdSnapshot } from "@/maker/motion/server/snapshots";
import { VIEW_MAX_SIDE } from "@/agent-server/view";

type Layout = { cols: number; rows: number; tile: { width: number; height: number }; width: number; height: number };
type Html = {
  SHEET: { maxSide: number; pad: number; gap: number; caption: number };
  sheetLayout(frame: { width: number; height: number }, count: number): Layout;
  frameMotionHtml(input: Record<string, unknown>): string;
};
type Route = { GET(req: Request, ctx: { params: Promise<{ canvasId: string; nodeId: string }> }): Promise<Response> };
const src = (p: string) => fileURLToPath(new URL("../../../src/" + p, import.meta.url));
const HTML = src("library/server/export/frame-motion-html.ts"), ROUTE = src("app/export/frame-motion/[canvasId]/[nodeId]/route.ts");
async function load<T>(path: string): Promise<T> {
  expect(existsSync(path), path + " exists").toBe(true);
  return (await import(/* @vite-ignore */ path)) as T;
}

const CANVAS = "frame-motion-page";
function snapshot(): FrameSnapshot {
  const doc = new Y.Doc();
  const id = createFrame(doc, { makeType: "motion", width: 400, height: 300, name: "Page <name>", background: "#102030", x: 0, y: 0 }, LOCAL);
  setTiming(doc, id, { durationS: 2, fps: 30 }, LOCAL);
  const mover = addShape(doc, { frameId: id, x: 10, y: 20, width: 40, height: 40, shape: "rect" }, LOCAL);
  setAnim(doc, mover, [{ prop: "x", t: 0, dur: 2, from: 0, to: 300, ease: "linear" }, { prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], LOCAL);
  addText(doc, { frameId: id, x: 10, y: 200, width: 200, height: 40, text: "<b>still</b>" }, LOCAL);
  return snapshotFromDoc(doc, id)!;
}
const get = async (path: string, nodeId: string, o: { canvasId?: string; host?: string } = {}) => {
  const { GET } = await load<Route>(ROUTE);
  const host = o.host ?? "127.0.0.1:5912";
  const canvasId = o.canvasId ?? CANVAS;
  return GET(new Request(`http://${host}/export/frame-motion/${canvasId}/${nodeId}${path}`, { headers: { host } }), { params: Promise.resolve({ canvasId, nodeId }) });
};

beforeEach(() => { vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_WEB_PORT", "5912"); });

describe("sheet layout", () => {
  it("keeps the whole sheet inside the view cap with the largest tile for any frame shape and count", async () => {
    const { SHEET, sheetLayout } = await load<Html>(HTML);
    expect(SHEET.maxSide).toBe(VIEW_MAX_SIDE);
    for (const [width, height] of [[400, 300], [1080, 1920], [1920, 1080], [4096, 4096], [1000, 100], [100, 1000], [64, 64]] as const) {
      for (let count = 1; count <= 9; count++) {
        const l = sheetLayout({ width, height }, count);
        const label = `${width}x${height} n=${count}`;
        expect(l.cols * l.rows, label).toBeGreaterThanOrEqual(count);
        expect(l.rows, label).toBe(Math.ceil(count / l.cols));
        expect(Math.max(l.width, l.height), label).toBeLessThanOrEqual(1024);
        expect(l.width, label).toBe(2 * SHEET.pad + l.cols * l.tile.width + (l.cols - 1) * SHEET.gap);
        expect(l.height, label).toBe(2 * SHEET.pad + l.rows * (l.tile.height + SHEET.caption) + (l.rows - 1) * SHEET.gap);
        for (const n of [l.width, l.height, l.tile.width, l.tile.height]) expect(Number.isInteger(n), label).toBe(true);
        expect(l.tile.width, label).toBeLessThanOrEqual(width);
        // No other column count gives a larger tile.
        for (let cols = 1; cols <= count; cols++) {
          const rows = Math.ceil(count / cols);
          const s = Math.min(1, (1024 - 2 * SHEET.pad - (cols - 1) * SHEET.gap) / (cols * width), (1024 - 2 * SHEET.pad - (rows - 1) * SHEET.gap - rows * SHEET.caption) / (rows * height));
          expect(l.tile.width + 1, label + " cols " + cols).toBeGreaterThanOrEqual(Math.floor(width * s));
        }
      }
    }
  });
});

describe("sheet page", () => {
  it("draws one posed frame per time in order, each scaled to its tile, with a digits-only caption and no script", async () => {
    const { frameMotionHtml, sheetLayout } = await load<Html>(HTML);
    const snap = snapshot();
    const times = [0, 0.5, 1.233];
    const html = frameMotionHtml({ ...snap, fonts: new Map(), times });
    const tiles = html.split("data-tile=").slice(1);
    expect(tiles).toHaveLength(3);
    const l = sheetLayout(snap.frame, 3);
    times.forEach((t, i) => {
      const css = poseCss(snap.children[0]!, t);
      expect(tiles[i]).toContain(`translate:${css.translate}`);
      expect(tiles[i]).toContain(`opacity:${css.opacity}`);
      expect(tiles[i]).toContain(`>${[0, 500, 1233][i]} ms<`);
      expect(tiles[i]).toContain(`width:${l.tile.width}px;height:${l.tile.height}px`);
      expect(tiles[i]!.match(/data-frame=/g)).toHaveLength(1);
    });
    expect(html).toContain("&lt;b&gt;still&lt;/b&gt;");
    expect(html).not.toContain("<script");
    // With scripts off Chrome draws its player controls over a video that has no poster.
    expect(html).toContain("video::-webkit-media-controls{display:none!important}");
    expect(html).not.toContain("Page ");
  });
});

describe("GET /export/frame-motion", () => {
  it("draws only a held snapshot, with the frame page's headers", async () => {
    const snap = snapshot(), id = snap.frame.id, token = holdSnapshot(CANVAS, id, snap);
    const res = await get(`?snap=${token}&t=0,1.966`, id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toMatch(/^default-src 'none'; img-src 'self' data:; media-src 'self'/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect((await res.text()).match(/data-tile=/g)).toHaveLength(2);

    expect((await get("?t=0", id)).status, "no token").toBe(404);
    expect((await get(`?snap=${"0".repeat(32)}&t=0`, id)).status, "unknown token").toBe(404);
    expect((await get("?snap=&t=0", id)).status, "empty token").toBe(404);
    expect((await get(`?snap=${token}&t=0`, "another-frame")).status, "another frame").toBe(404);
    expect((await get(`?snap=${token}&t=0`, id, { canvasId: "another-canvas" })).status, "another canvas").toBe(404);
    const sheet = holdSheetSnapshot("storyboard", CANVAS, id, { title: "x", frames: [snap] });
    expect((await get(`?snap=${sheet}&t=0`, id)).status, "another kind").toBe(404);
    dropSnapshot(sheet); dropSnapshot(token);
    expect((await get(`?snap=${token}&t=0`, id)).status, "dropped token").toBe(404);
    expect(heldCount()).toBe(0);
  });

  it("refuses missing, empty, malformed, too many and out-of-range times", async () => {
    const snap = snapshot(), id = snap.frame.id, token = holdSnapshot(CANVAS, id, snap);
    const nine = Array.from({ length: 9 }, (_, i) => `0.${i}`).join(",");
    expect((await get(`?snap=${token}&t=${nine}`, id)).status).toBe(200);
    for (const q of ["", "&t=", "&t=0,", "&t=,0", "&t=0,,1", "&t=2", "&t=0,2", "&t=2.001", "&t=-1", "&t=1e0", "&t=0.1234", "&t=NaN", "&t=%200", `&t=${nine},1`]) {
      expect((await get(`?snap=${token}${q}`, id)).status, q).toBe(400);
    }
    dropSnapshot(token);
  });

  it("refuses a foreign caller even with a held token", async () => {
    const snap = snapshot(), id = snap.frame.id, token = holdSnapshot(CANVAS, id, snap);
    const res = await get(`?snap=${token}&t=0`, id, { host: "evil.example" });
    expect(res.status).toBe(403);
    dropSnapshot(token);
  });
});
