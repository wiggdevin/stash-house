import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterAll, describe, expect, it } from "vitest";
import { measureVideo, type MeasuredShot } from "../../src/motion-studio/measure";
import { readCards, type Outline } from "../../src/motion-studio/measure/cards";
import { groupUnits, type Blob } from "../../src/motion-studio/measure/extract";
import { splitLine } from "../../src/motion-studio/measure/letters";
import { track, type Item } from "../../src/motion-studio/measure/track";
import { bins, ffmpeg, ramp, rawClip, workDir, type Paint, type RawClip } from "./fixture";

const FRAME = 1000 / 24, soft = (t: number, a: number, b: number) => { const p = ramp(t, a, b); return p * p * (3 - 2 * p); };
/** Gaps with a place or a time: what the scorer counts as not measured. */
const open = (s: MeasuredShot) => s.unmeasured.filter((u) => u.box || u.startMs !== undefined);

describe.skipIf(!bins)("what measuring a clip says about it", { timeout: 60_000 }, () => {
  const dir = workDir(); afterAll(() => dir.clean()); let n = 0;
  const shotOf = async (draw: (p: Paint, ms: number) => void, o: Partial<RawClip> = {}) => { const m = await measureVideo(rawClip(dir.path(`g${n++}.mp4`), { secs: 2, ...o }, draw)); expect(m.shots).toHaveLength(1); return m.shots[0]!; };

  it("reads a steady pan as a camera move, with its size", async () => {
    const s = await shotOf((p, t) => { for (let i = 0; i < 9; i++) p(i * 90 - t * 0.05, 40 + (i % 3) * 70, 50, 40, 120 + i * 14); });
    expect(s.camera.moving).toBe(true); expect(s.camera.note).toMatch(/one camera move or one group/);
    const all = s.camera.spans.reduce((d, x) => d + x.dx, 0), ms = s.camera.spans.at(-1)!.endMs - s.camera.spans[0]!.startMs; expect(Math.abs((all * 480) / ms + 0.05)).toBeLessThan(0.005); expect(open(s)).toEqual([]);
  });
  it("does not call one moving thing a camera move", async () => { const s = await shotOf((p, t) => p(40 + 300 * soft(t, 400, 1400), 90, 120, 90, 200)); expect(s.camera.moving).toBe(false); expect(s.parts).toHaveLength(1); expect(open(s)).toEqual([]); });
  it("follows a faint grey box", async () => {
    const s = await shotOf((p, t) => p(100 + 200 * soft(t, 400, 1200), 90, 120, 90, 29)); expect(s.parts).toHaveLength(1); expect(s.parts[0]!.moves).toHaveLength(1); const v = s.parts[0]!.moves[0]!; expect(Math.abs((v.to.x - v.from.x) * 480 - 200)).toBeLessThan(3); expect(open(s)).toEqual([]);
  });
  it("names the time and place of a move too faint and thin to be a part", async () => {
    const s = await shotOf((p, t) => { p(100, 90, 120, 90, 180); p(300, 60 + 100 * soft(t, 400, 1200), 100, 6, 30); }); expect(s.parts).toHaveLength(1);
    const [u] = open(s); expect(u?.what).toMatch(/no listed part explains/); expect(u!.startMs).toBeGreaterThan(300); expect(u!.endMs).toBeLessThan(1300); expect(u!.box!.x * 480).toBeLessThan(301); expect((u!.box!.x + u!.box!.w) * 480).toBeGreaterThan(399); expect((u!.box!.y + u!.box!.h) * 272).toBeGreaterThan(150);
  });
  it("names a change inside a part that rests", async () => { const s = await shotOf((p, t) => { p(100, 60, 280, 150, 200); if (t > 900) for (const [x, y] of [[180, 100], [200, 100], [180, 120]] as const) p(x, y, 3, 3, 40); }); const [u] = open(s); expect(u?.what).toMatch(/inside s1\.p1 while its box rests/); expect(Math.abs(u!.endMs! - 917)).toBeLessThan(FRAME + 1); });
  it("reads a slow fade as one move", async () => { const s = await shotOf((p, t) => { p(100, 90, 120, 90, 180); p(300, 60, 100, 60, 20 + 60 * soft(t, 200, 1900)); }), p = s.parts.find((x) => x.boxes[0]!.x > 0.5)!; expect(p.moves).toHaveLength(1); expect(p.moves[0]!.changes).toEqual(["opacity"]); expect(p.moves[0]!.settleMs - p.moves[0]!.startMs).toBeGreaterThan(900); expect(open(s)).toEqual([]); });
  it("follows two nested boxes that trade colours, and says when they do", async () => {
    const s = await shotOf((p, t) => { const on = t >= 1000; p(120, 60, 200, 150, on ? 120 : 220); p(170, 95, 100, 80, on ? 220 : 120); }); expect(s.parts).toHaveLength(2); expect(s.parts[1]!.parent).toBe("s1.p1");
    const [r] = s.parts[1]!.recolors!; expect(Math.abs(r!.endMs - 1000)).toBeLessThan(FRAME); expect(Math.abs(r!.from[0] - 120)).toBeLessThan(6); expect(Math.abs(r!.to[0] - 220)).toBeLessThan(6);
  });
  it("gives a moving grid of dots as one field, and says so", async () => {
    const s = await shotOf((p, t) => { for (let i = 0; i < 20; i++) for (let j = 0; j < 11; j++) p(20 + i * 22 + 8 * Math.sin(t / 300 + i / 3), 16 + j * 22 + 6 * Math.sin(t / 250 + j / 2), 5, 5, 220); }); expect(s.parts).toHaveLength(1); expect(s.parts[0]!.marks).toBe(220); expect(open(s).map((u) => u.what)).toEqual(["the paths of up to 220 small like marks"]);
  });
  it("adds no gaps to a clip that holds still or is encoded poorly", async () => { for (const crf of [12, 34]) { const s = await shotOf((p, t) => { p(100, 90, 120, 90, 180); for (let i = 0; i < 8; i++) p(260 + i * 20, 100 + 40 * soft(t, 500, 1100), 12, 30, 230); }, { crf }); expect(open(s)).toEqual([]); expect(s.strategies.map((x) => x.name)).toEqual(["regions"]); } });
  it("says how many parts were left out, how large they were and when", async () => {
    // Eight marks at a time, up for four frames and gone for four, twenty times over: 160 parts.
    const s = await shotOf((p, t) => { const f = Math.round(t / FRAME), k = Math.floor(f / 8); if (f % 8 < 4) for (let i = 0; i < 8; i++) p(20 + (i % 4) * 115, 20 + (i >> 2) * 130 + (k % 3) * 20, 16 + k + i * 2, 12 + k, 120 + (((k * 8 + i) * 29) % 120)); }, { secs: 160 / 24 });
    expect(s.parts).toHaveLength(120); const u = s.unmeasured.find((x) => x.reason === "only the 120 largest parts of a shot are listed"); expect(u?.what).toMatch(/^40 smaller or briefer parts, each 0\.1% to 0\.3% of the frame and seen for 4 frames$/); expect(u!.box).toBeDefined(); expect(u!.endMs).toBeGreaterThan(u!.startMs!);
  });
  it("reads a very tall, narrow clip at a size it can hold", async () => { const s = await shotOf((p, t) => p(2, 200 + 2000 * soft(t, 300, 900), 12, 400, 220), { secs: 1.5, width: 16, height: 4096 }); expect(s.parts.length).toBeGreaterThan(0); }, 60_000);
  it("gives back what a shot held when the shot ends", async () => {
    const busy = (light: boolean) => (p: Paint, t: number) => { if (light) p(0, 0, 480, 272, 235); for (let i = 0; i < 150; i++) p(8 + (i % 15) * 31 + 6 * Math.sin(t / 300 + i), 8 + Math.floor(i / 15) * 26, 8 + (i % 4) * 3, 14, light ? 40 + (i % 5) * 20 : 130 + (i % 5) * 25); };
    const a = rawClip(dir.path("a.mp4"), { secs: 1 }, busy(false)), b = rawClip(dir.path("b.mp4"), { secs: 1 }, busy(true)); ffmpeg("-i", a, "-i", b, "-filter_complex", "[0][1]concat=n=2[v]", "-map", "[v]", "-c:v", "libx264", "-crf", "14", dir.path("ab.mp4")); ffmpeg("-stream_loop", "3", "-i", dir.path("ab.mp4"), "-c", "copy", dir.path("many.mp4"));
    // Counted right after a collection, one frame into each new shot, so a few shots are enough to see one that is kept.
    // Collected twice: the first can return before the frames it found dead are given back, and up to 40 MB of them then still counts.
    setFlagsFromString("--expose-gc"); const collect = runInNewContext("gc") as () => void, marks: number[] = [], pixels: number[] = [], grows = (v: number[]) => (Math.min(...v.slice(-3)) - Math.min(...v.slice(0, 3))) / 1e6; let last = 0;
    const m = await measureVideo(dir.path("many.mp4"), { onProgress: (k, of) => { last = k / of; if (k > 1 && k % 24 === 1) { collect(); collect(); const u = process.memoryUsage(); marks.push(u.heapUsed); pixels.push(u.arrayBuffers); } } }); expect(m.shots).toHaveLength(8); expect(marks).toHaveLength(7); expect(last).toBe(1);
    // Keeping every shot's marks adds 26 MB, and keeping its frames far more. Giving them back leaves about 2, the results.
    expect(grows(marks)).toBeLessThan(12); expect(grows(pixels)).toBeLessThan(12);
  });
  it("says when two halves of a picture trade greys, which leaves every average as it was", async () => {
    const s = await shotOf((p, t) => { const on = t >= 1000; p(12, 10, 228, 252, on ? 230 : 90); p(240, 10, 228, 252, on ? 90 : 230); }); expect(s.parts).toHaveLength(2); for (const p of s.parts) { expect(p.recolors).toHaveLength(1); expect(Math.abs(p.recolors![0]!.endMs - 1000)).toBeLessThan(FRAME); }
  });
  it("leaves no files and no reader behind when it is stopped", async () => {
    const file = rawClip(dir.path("stop.mp4"), { secs: 3 }, (p, t) => p(40 + t / 10, 90, 120, 90, 200)), stop = new AbortController(), before = readdirSync(dir.dir).length, readers = () => { try { return execFileSync("pgrep", ["-lP", String(process.pid)], { timeout: 10_000 }).toString().match(/ff(mpeg|probe)/g) ?? []; } catch { return []; } }; await expect(measureVideo(file, { signal: stop.signal, onProgress: (k) => { if (k === 30) { expect(readers()).toHaveLength(1); stop.abort(); } } })).rejects.toMatchObject({ reason: "cancelled" });

    expect(readers()).toEqual([]); expect(readdirSync(dir.dir).length).toBe(before); expect(existsSync(file)).toBe(true);
  });
});

describe("reading marks in a picture", () => {
  const blob = (x0: number, x1: number, y0: number, y1: number, o: Partial<Blob> = {}): Blob => ({ x0, x1, y0, y1, area: (x1 - x0) * (y1 - y0) * 0.7, color: [0, 0, 0], strength: 250, parent: -1, surface: false, shape: new Uint8Array(16), flat: 1, stroke: 40, ...o }), white = [253, 253, 253] as const;
  it("keeps a squashed word in one piece, apart from the tall word over it", () => {
    const tall = [0, 1, 2, 3].map((i) => blob(190 + i * 110, 295 + i * 110, 18, 440, { stroke: 60 })), flat = [0, 1, 2, 3, 4, 5].map((i) => blob(18 + i * 100, 112 + i * 100, 470, 485));
    // Thin counters are blurred with the letter around them, so their colour is well off the ground's.
    const counter = blob(140, 155, 474, 479, { parent: 5, color: [160, 160, 160] }), { units } = groupUnits([...tall, ...flat, counter], 740, white); expect(units.filter((u) => u.kind === "text").map((u) => u.blobs.length).sort()).toEqual([4, 6]);
  });
  it("still joins a dot to the letter under it", () => { const { units } = groupUnits([blob(20, 40, 40, 100, { stroke: 12 }), blob(50, 60, 40, 100, { stroke: 10 }), blob(50, 60, 22, 32, { stroke: 10 }), blob(70, 90, 40, 100, { stroke: 12 })], 480, white); expect(units).toHaveLength(1); });
  it("follows two words that trade places by their letters, not by their order", () => {
    const shape = (k: number) => Uint8Array.from({ length: 16 }, (_, i) => ((i * 7 + k * 5) % 11 < 5 ? 255 : 0)), one = [1, 1, 1, 1].map(shape), two = one.map((l) => l.map((x) => 255 - x)), word = (x0: number, letters: Uint8Array[]): Item => ({ x0, x1: x0 + 120, y0: 10, y1: 60, color: [255, 255, 255], strength: 255, area: 4000, kind: "text", marks: 4, parent: -1, letters });
    const tracks = track([[word(10, one), word(150, two)], [word(10, one), word(150, two)], [word(10, two), word(150, one)]], 0); for (const t of tracks) expect(new Set(t.items.map((i) => i.letters)).size).toBe(1);
  });
  it("carries on after a frame with no cards in it", () => {
    const w = 400, h = 200, sizes = [60, 80, 100, 80, 60], row = (dx: number): Outline => { const top = new Int16Array(w).fill(-1), bottom = new Int16Array(w).fill(-1); sizes.forEach((s, i) => { for (let x = 30 + i * 60 + dx; x < 90 + i * 60 + dx; x++) { top[x] = 100 - s; bottom[x] = 100 + s; } }); return { top, bottom, solid: 1 }; }, none: Outline = { top: new Int16Array(w).fill(-1), bottom: new Int16Array(w).fill(-1), solid: 0 };
    const run = [none, ...[0, 3, 6, 9].map(row), none, ...[12, 15, 18, 18].map(row), none]; expect(() => readCards(run, w, h)).not.toThrow(); const got = readCards(run, w, h); if (got) expect(got.ids.length).toBeLessThanOrEqual(6);
  });
  it("gives no letters for a line it cannot read", () => { expect(splitLine({ y0: 0, y1: 4, first: 0, frames: [] })).toBeNull(); });
});
