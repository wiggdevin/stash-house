import { afterAll, describe, expect, it } from "vitest";
import { capturePartBoxes, exportMp4, frameTimes } from "../../src/motion-studio/frames";
import { checkMotionKept, scorePage, type ScoreManifest } from "../../src/motion-studio/score";
import { canRender, fixturePage, workDir, type Fixture, type FixturePart } from "./fixture";

const W = 320, H = 180, FPS = 24, size = { width: W, height: H, fps: FPS };
const slide = (over: Partial<FixturePart> = {}, by = 100, start = 400): FixturePart => ({ id: "title", x: 40, y: 60, w: 60, h: 40, fill: "#eee", ...over, keys: [{ t: start }, { t: start + 500, x: (over.x ?? 40) + by }] });
const badge = (from = 1100): FixturePart => ({ id: "badge", x: 250, y: 20, w: 30, h: 30, fill: "#eee", opacity: 0, keys: [{ t: from }, { t: from + 300, opacity: 1 }] });
const page = (parts: FixturePart[], durationMs = 2000): Fixture => ({ width: W, height: H, durationMs, ground: "#111", parts });

describe.skipIf(!canRender)("motion kept: render against render, never the reference", { timeout: 120_000 }, () => {
  const check = (parts: FixturePart[], anchors = {}, durationMs = 2000) => checkMotionKept({ before: fixturePage(page([slide(), badge()])), after: fixturePage(page(parts, durationMs)), ...size, parts: ["title", "badge"], anchors });
  it("keeps through new copy, new colours, another place and one frame", async () => {
    expect((await check([slide({ x: 90, y: 100, fill: "#36c" }), badge()])).instructions).toEqual([]);
    // Longer copy, still aligned left: only the left edge travels as before.
    const wide = await check([slide({ w: 110 }), badge()], { title: { x: "left" } }); expect([wide.kept, wide.parts[0]!.sizeChanged]).toEqual([true, true]);
    expect((await check([slide({}, 100, 440), badge(1140)])).kept).toBe(true);
  });
  it.each([
    ["late", [slide({}, 100, 600), badge()], /^title: moves from \d+ ms, but now starts (19|20)\d ms late/],
    ["travels less", [slide({}, 60), badge()], /^title: .*1[23]\.\d% of the frame further (left|right) than before/],
    // Starts at the same time after a long rest, so only its end may be named.
    ["moves for longer", [{ ...slide(), keys: [{ t: 400 }, { t: 1300, x: 140 }] }, badge()], /^title: moves until 8[67]\d ms, but now ends (37|38|39)\d ms late;/],
    ["does not move", [slide({}, 0), badge()], /^title: no longer moves/],
    ["does not fade", [slide(), { ...badge(), opacity: 1, keys: [] }], /^badge: .*no longer fades/],
    ["is gone", [slide()], /^badge: never shows in the new version/],
  ] as [string, FixturePart[], RegExp][])("tells when a part %s", async (_, parts, line) => { const r = await check(parts); expect(r.kept).toBe(false); expect(r.instructions).toHaveLength(1); expect(r.instructions[0]).toMatch(line); });
  it("tells when the length changed", async () => { expect((await check([slide(), badge()], {}, 2300)).instructions[0]).toBe("The new version is 300 ms longer."); });
});

describe.skipIf(!canRender)("motion studio score: a page and its own boxes", { timeout: 120_000 }, () => {
  const work = workDir(); afterAll(work.clean);
  const manifest: ScoreManifest = { parts: [{ name: "title", roi: [0, 0.2, 1, 0.7], method: "box", moves: [{ what: "slides", startMs: 400, endMs: 900 }] }] };
  it("takes the boxes from the page it scores", async () => {
    const ref = fixturePage(page([slide()])), reference = work.path("ref.mp4"), made = await exportMp4(ref, { ...size, out: reference }), times = frameTimes(made.durationMs, FPS), boxes = { reference: (await capturePartBoxes(ref, { width: W, height: H, parts: ["title"], times })).boxes };
    const same = await scorePage({ reference, manifest, boxes, render: { page: ref, ...size } }); expect(same.instructions).toEqual([]); expect([same.verdict, same.counts.pass]).toEqual(["pass", 2]);
    const off = await scorePage({ reference, manifest, boxes, render: { page: fixturePage(page([slide({ x: 56 })])), ...size } }); expect(off.verdict).toBe("miss"); expect(off.rows[0]).toMatchObject({ status: "miss", why: "position" }); expect(off.instructions[0]).toMatch(/5\.0% of the frame too far right/);
    const blank = await scorePage({ reference, manifest, boxes, render: { page: fixturePage(page([])), ...size } }); expect(blank.verdict).toBe("miss"); expect(blank.rows[0]!.position!.missing).toBeGreaterThan(40);
  });
});
