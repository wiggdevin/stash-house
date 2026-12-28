import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScoreManifestSchema, scorePositions, scoreVideos, type BoxSample, type ScoreManifest } from "../../src/motion-studio/score";
import { canRender, ffmpeg, video, workDir, type Fixture, type FixturePart, type Key } from "./fixture";

const W = 480, H = 270, EASE: [number, number, number, number] = [0.6, 0, 0.2, 1];
const roi = (x: number, y: number, w: number, h: number): [number, number, number, number] => [x / W, y / H, (x + w) / W, (y + h) / H];
// Four lines of large type; every line changes width three times.
const WORDS = ["HAMBURG", "OSLO", "VALENCIA", "TOKYO"], STOPS = [[0, 440], [400, 440], [1100, 250], [1600, 250], [2300, 400], [2800, 400], [3500, 200]] as const;
const typeParts = (words = WORDS): FixturePart[] => words.map((text, i) => ({ id: `line ${i + 1}`, text, size: 50, fit: true, x: 20, y: 12 + i * 64, w: 440 - i * 10, h: 50, keys: STOPS.slice(1).map(([t, w]): Key => ({ t, w: w - i * 10, ease: EASE })) }));
const type = (over: Partial<Fixture> = {}): Fixture => ({ width: W, height: H, durationMs: 4000, ground: "#000", parts: typeParts(), ...over });
const typeKey: ScoreManifest = { parts: WORDS.map((_, i) => ({ name: `line ${i + 1}`, roi: roi(10, 6 + i * 64, 460, 62), method: "energy", moves: [[400, 1100], [1600, 2300], [2800, 3500]].map(([startMs, endMs], k) => ({ what: `width change ${k + 1}`, startMs: startMs!, endMs: endMs! })) })) };
// A panel that opens and closes, with a label and a badge inside it.
const panelParts = (fill = "#111"): FixturePart[] => [
  { id: "panel", fill, radius: 18, x: 190, y: 100, w: 100, h: 36, keys: [{ t: 500 }, { t: 1000, x: 90, w: 300, h: 70, ease: EASE }, { t: 2600 }, { t: 3100, x: 190, w: 100, h: 36, ease: EASE }] },
  { id: "label", text: "Ready", size: 24, x: 120, y: 122, w: 80, h: 24, z: 1, opacity: 0, keys: [{ t: 1250 }, { t: 1550, opacity: 1 }, { t: 1950 }, { t: 2200, opacity: 0 }] },
  { id: "badge", fill: "#ff5a36", radius: 9, x: 330, y: 125, w: 18, h: 18, z: 1, opacity: 0, keys: [{ t: 1250 }, { t: 1600, opacity: 1, x: 350 }, { t: 2000 }, { t: 2250, opacity: 0 }] }];
const panel = (over: Partial<Fixture> = {}): Fixture => ({ width: W, height: H, durationMs: 3600, ground: "#c9c9cf", parts: panelParts(), ...over });
const panelKey: ScoreManifest = { parts: [
  { name: "panel", roi: roi(80, 90, 320, 90), method: "energy", moves: [{ what: "opens", startMs: 500, endMs: 1000 }, { what: "closes", startMs: 2600, endMs: 3100 }] },
  { name: "label", roi: roi(116, 118, 90, 32), method: "energy", moves: [{ what: "fades in", startMs: 1250, endMs: 1550 }, { what: "fades out", startMs: 1950, endMs: 2200 }] },
  { name: "badge", roi: roi(326, 120, 50, 28), method: "energy", moves: [{ what: "slides in", startMs: 1250, endMs: 1600 }, { what: "fades out", startMs: 2000, endMs: 2250 }] }] };

describe.skipIf(!canRender)("motion studio score: controls", { timeout: 180_000 }, () => {
  const work = workDir(), p = work.path, FT = 1000 / 24, FP = 1000 / 24;
  beforeAll(async () => {
    await video(type(), p("type.mp4")); await video(panel(), p("panel.mp4"));
    await video(type({ shiftMs: FT }), p("type-late1.mp4")); await video(type({ shiftMs: 2 * FT }), p("type-late2.mp4"));
    await video(type({ parts: typeParts(["OSLO", "HAMBURG", "VALENCIA", "TOKYO"]) }), p("type-swapped.mp4")); await video(type({ parts: typeParts().filter((x) => x.id !== "line 3") }), p("type-missing-line.mp4"));
    ffmpeg("-i", p("panel.mp4"), "-c:v", "libx264", "-crf", "23", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-colorspace", "bt709", p("panel-reencoded.mp4"));
    await video(panel({ shiftMs: FP }), p("panel-late1.mp4")); await video(panel({ shiftMs: 3 * FP }), p("panel-late3.mp4")); await video(panel({ shiftMs: -3 * FP }), p("panel-early3.mp4"));
    await video(panel({ parts: [] }), p("panel-missing.mp4"));
    // Same boxes at the same times, light where the original is dark.
    ffmpeg("-i", p("panel.mp4"), "-vf", "negate", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-colorspace", "bt709", p("panel-wrong-look.mp4"));
  }, 180_000);
  afterAll(work.clean);

  const cases: [string, string, ScoreManifest, boolean, number][] = [
    ["one frame late", "type-late1", typeKey, true, 0], ["two frames late", "type-late2", typeKey, false, 12], ["two lines swapped", "type-swapped", typeKey, false, 6], ["a line missing", "type-missing-line", typeKey, false, 3],
    ["encoded again", "panel-reencoded", panelKey, true, 0], ["one frame late", "panel-late1", panelKey, true, 0], ["three frames late", "panel-late3", panelKey, false, 6], ["three frames early", "panel-early3", panelKey, false, 6], ["everything missing", "panel-missing", panelKey, false, 6], ["right motion, wrong look", "panel-wrong-look", panelKey, false, 6]];
  it.each(cases)("%s (%s)", async (_, name, manifest, pass, misses) => {
    const r = await scoreVideos({ reference: p(`${name.split("-")[0]}.mp4`), render: p(`${name}.mp4`), manifest });
    expect({ pass: r.pass, misses: r.counts.miss, unmeasured: r.counts.unmeasured }).toEqual({ pass, misses, unmeasured: 0 });
    // Each missed move is told, and so is what the whole-frame check saw beside it.
    if (pass) expect(r.instructions).toEqual([]); else expect(r.instructions.length).toBeGreaterThanOrEqual(misses);
  });

  it("says which part and move is off, by how much and which way", async () => {
    const r = await scoreVideos({ reference: p("panel.mp4"), render: p("panel-late3.mp4"), manifest: panelKey }), first = r.instructions[0]!;
    const off = r.rows[0]!.startOffMs!; expect(Math.abs(off - 125)).toBeLessThan(12);
    expect(first).toMatch(new RegExp(`^panel, "opens": starts ${off} ms late\\. Start it ${off} ms earlier\\. settles \\d+ ms late\\. Let it settle \\d+ ms earlier\\.$`));
    const gone = await scoreVideos({ reference: p("panel.mp4"), render: p("panel-missing.mp4"), manifest: panelKey }); expect(gone.instructions[0]).toMatch(/^panel, "opens": nothing changes here, but the reference changes from \d+ to \d+ ms\. Add this move\.$/);
    expect(r.diagnostics.ssim.length).toBeGreaterThan(0); expect(r.diagnostics.ssim.every((s) => s.value !== null && s.value <= 1)).toBe(true);
  });
  it("never passes a move the reference does not show, a part with no boxes, or an empty key", async () => {
    const run = (manifest: ScoreManifest, more = {}) => scoreVideos({ reference: p("panel.mp4"), render: p("panel.mp4"), manifest, ...more });
    const wrong = await run({ parts: [{ name: "corner", roi: [0, 0, 0.1, 0.1], method: "energy", moves: [{ what: "blinks", startMs: 500, endMs: 900 }] }] }); expect([wrong.pass, wrong.counts.unmeasured]).toEqual([false, 1]); expect(wrong.instructions[0]).toContain("not measured");
    expect((await run({ parts: [{ ...panelKey.parts[0]!, method: "box" }] })).counts.unmeasured).toBe(1);
    expect((await run({ parts: [] })).pass).toBe(false);
  });
  it("leaves out pixels reused from the reference, and scores nothing on them alone", async () => {
    const whole = await scoreVideos({ reference: p("panel.mp4"), render: p("panel.mp4"), manifest: panelKey, reused: [{ roi: [0, 0, 1, 1], startMs: 0, endMs: 9999 }] }); expect([whole.pass, whole.counts.excluded, whole.counts.pass]).toEqual([false, 6, 0]);
    // The badge of the wrong render is hidden from the score; the rest still misses.
    const badge = [{ roi: panelKey.parts[2]!.roi, startMs: 0, endMs: 9999 }], some = await scoreVideos({ reference: p("panel.mp4"), render: p("panel-late3.mp4"), manifest: panelKey, reused: badge });
    expect(some.rows.filter((r) => r.part === "badge").map((r) => r.status)).toEqual(["excluded", "excluded"]); expect(some.counts.miss).toBe(4);
  });
  it("scores one shot at a time and names the shot in a miss", async () => {
    const shots = [{ id: "s1", startMs: 0, endMs: 2450 }, { id: "s2", startMs: 2450, endMs: 3600 }], manifest = { shots, parts: panelKey.parts };
    const all = await scoreVideos({ reference: p("panel.mp4"), render: p("panel-late3.mp4"), manifest }); expect(all.shots.map((s) => [s.id, s.pass, s.counts.miss])).toEqual([["s1", false, 5], ["s2", false, 1]]); expect(all.instructions[0]).toMatch(/^Shot s1, panel/);
    const one = await scoreVideos({ reference: p("panel.mp4"), render: p("panel-late3.mp4"), manifest, shots: ["s2"] }); expect(one.rows.map((r) => r.shot)).toEqual(["s2"]);
    expect(one.rows).toEqual(all.rows.filter((r) => r.shot === "s2"));
    await expect(scoreVideos({ reference: p("panel.mp4"), render: p("panel.mp4"), manifest, shots: ["s9"] })).rejects.toThrow("no shot is called s9");
  });
});

describe("motion studio score: boxes and the key", () => {
  const path = (dx = 0, late = 0): BoxSample[] => Array.from({ length: 30 }, (_, i) => { const u = Math.min(1, Math.max(0, (i - 5 - late) / 15)); return { t: i * 40, x: 0.1 + 0.5 * u + dx, y: 0.2, w: 0.2, h: 0.1 }; });
  it("allows 3% of the frame on every edge", () => {
    expect(scorePositions(path(), path(0.029), 40).status).toBe("pass"); const off = scorePositions(path(), path(0.04), 40);
    expect([off.status, off.worst!.dx.toFixed(3), off.lateMs]).toEqual(["miss", "0.040", null]);
  });
  it("tells a late path from a wrong one, and missing boxes from both", () => {
    expect(scorePositions(path(), path(0, 3), 40)).toMatchObject({ status: "miss", lateMs: 120 }); expect(scorePositions(path(), path(0, -3), 40).lateMs).toBe(-120);
    expect(scorePositions(path(), path().slice(3), 40)).toMatchObject({ status: "miss", missing: 3, lateMs: null }); expect(scorePositions([], path(), 40).status).toBe("unmeasured");
    expect(scorePositions(path().slice(0, 15), path(), 40)).toMatchObject({ status: "miss", missing: 0, extraAt: 640 });
  });
  it("refuses keys that name a shot that is not there or a part twice", () => {
    const part = { name: "a", roi: [0, 0, 1, 1], moves: [] }; expect(ScoreManifestSchema.safeParse({ parts: [part, part] }).success).toBe(false);
    expect(ScoreManifestSchema.safeParse({ parts: [{ ...part, shot: "s1" }] }).success).toBe(false); expect(ScoreManifestSchema.safeParse({ parts: [{ ...part, roi: [0.5, 0, 0.5, 1] }] }).success).toBe(false);
  });
});
