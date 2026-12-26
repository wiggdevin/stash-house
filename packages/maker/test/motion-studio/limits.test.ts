import { linkSync, readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { pairParts } from "../../src/motion-studio/score/pair";
import { likenessAt, type RegionTrace } from "../../src/motion-studio/score/energy";
import { summarize, type SummaryInput } from "../../src/motion-studio/score/summary";
import { widthFor, type Question } from "../../src/motion-studio/score/guided";
import { together } from "../../src/motion-studio/together";
import { scorePlan } from "../../src/motion-studio/score/plan";
import type { Measurement } from "../../src/motion-studio/measure";
import { ScoreManifestSchema, scorePage, scorePositions, scoreVideos, type BoxSample, type ScoreInput, type ScoreManifest, type ScoreRow } from "../../src/motion-studio/score";
import { bins, ffmpeg, rawClip, workDir, type Paint, type RawClip } from "./fixture";

const box = (t: number, x = 0.2, w = 0.2): BoxSample => ({ t, x, y: 0.4, w, h: 0.2 }), every = (step: number, to: number, x?: (t: number) => number) => Array.from({ length: Math.floor(to / step) + 1 }, (_, i) => box(i * step, x?.(i * step)));

describe("motion studio score: what a pass may rest on", () => {
  it("does not read a box between two samples that are far apart", () => {
    const p = scorePositions(every(40, 1000), [box(0), box(1000)], 40); expect(p.status).toBe("miss"); expect(p.missing).toBeGreaterThan(15);
  });
  it("sees a box that is somewhere else for one frame", () => {
    const p = scorePositions(every(40, 1000), every(40, 1000, (t) => (t === 480 ? 0.7 : 0.2)), 40); expect(p.status).toBe("miss"); expect(p.worst).toMatchObject({ t: 480 }); expect(p.worst!.dx).toBeCloseTo(0.5);
    expect(scorePositions(every(40, 1000, (t) => 0.2 + t / 4000), every(40, 1000, (t) => 0.2 + Math.max(0, t - 40) / 4000), 40).status).toBe("pass");
    // Two words read as one for a frame more than in the reference, just where its own word begins to be followed.
    const words = every(40, 1000).filter((b) => b.t >= 480), one = words.map((b) => (b.t === 480 ? { ...b, x: b.x - 0.1, w: b.w + 0.1 } : b)); expect(scorePositions(words, one, 40, { startMs: 0, endMs: 1000 }).status).toBe("pass");
    // No later than the time tolerance.
    expect(scorePositions(words, words.map((b) => (b.t === 600 ? { ...b, x: b.x - 0.1, w: b.w + 0.1 } : b)), 40, { startMs: 0, endMs: 1000 })).toMatchObject({ status: "miss", worst: { t: 600 } });
  });
  it("does not take a hidden frame for likeness when the one beside it is the opposite", () => {
    const look = Uint8Array.from({ length: 576 }, (_, i) => (i % 2 ? 230 : 20)), other = look.map((v) => 250 - v), all = new Uint8Array(576).fill(1), trace = (looks: Uint8Array[], hidden: (Uint8Array | undefined)[]): RegionTrace => ({ times: looks.map((_, i) => i * 40), change: new Float64Array(looks.length), looks, hidden, left: new Float32Array(looks.length).fill(1) });
    expect(likenessAt(trace([look], [undefined]), trace([other, look], [undefined, all]), 0)).toBeLessThan(0); expect(likenessAt(trace([look], [undefined]), trace([look], [all]), 0)).toBe(1);
  });
  it("gives one part of the page to one measured part, also as a member of a group", () => {
    const got = { a: every(40, 400), "a + b": every(40, 400).map((b) => ({ ...b, w: 0.215 })) }, ids = pairParts({ wanted: [{ key: "1", boxes: got.a }, { key: "2", boxes: got["a + b"] }], got, frameMs: 40 }).map((p) => p.id);
    expect(ids.filter((id) => id !== null)).toHaveLength(1);
  });

  it("can hold a cut at every frame of the longest video", () => {
    const shots = Array.from({ length: 7200 }, (_, i) => ({ id: `s${i + 1}`, startMs: i * 16, endMs: (i + 1) * 16, kind: "graphics", parts: [], slots: [], unmeasured: [], camera: { moving: false, spans: [] } }));
    expect(ScoreManifestSchema.safeParse(scorePlan({ source: { frameMs: 16, durationMs: 115_200 }, shots } as unknown as Measurement).manifest).error?.issues).toBeUndefined();
  });

  const row = (o: Partial<ScoreRow>): ScoreRow => ({ part: "a", shot: null, method: "box", what: "", listedMs: [0, 1000], status: "pass", why: "", ...o });
  const told = (rows: ScoreRow[], checked = true, more: Partial<SummaryInput> = {}) => summarize({
    score: { verdict: "not_fully_measured", rows, areas: [], gaps: [], shots: [], instructions: [], frame: { checked, frames: 0, excluded: 0, cut: false }, gates: { duration: { ok: true, referenceMs: 1000, renderMs: 1000 }, shape: { ok: checked, reference: "1x1", render: "1x2" } } },
    plan: { manifest: { parts: [] }, boxes: { reference: {}, limits: {} }, gaps: [], footage: [], leftOut: [] }, pairs: [], captured: {}, reference: {}, limits: {}, spare: [], layout: {}, tree: { parts: [], drawn: () => true, text: () => false, group: () => null, moves: () => false, holders: () => [] }, frameMs: 40, diff: { cols: 0, rows: 0, cw: 1, ch: 1, pixels: 1, frameMs: 40, at: new Map() }, ...more,
  } as unknown as SummaryInput);
  it("counts no move as matched while the path it is on was not read", () => { expect(told([row({ what: "moves right" }), row({ status: "unmeasured", why: "x" })]).motion.moves).toEqual({ matched: 0, of: 1, notMeasured: 1 }); });
  it("does not call pictures right that were never compared", () => { expect(told([], false).picture.ok).toBe(false); expect(told([]).picture.ok).toBe(true); });
  it("tells two absences as two", () => {
    const ref = every(40, 1000), got = ref.filter((b) => (b.t < 200 || b.t > 280) && (b.t < 800 || b.t > 880)), position = scorePositions(ref, got, 40), pair = { key: "a", shot: "s1", name: "a", part: "a", render: "s1/p1", measured: "p1", distance: 0, also: [], on: null };
    const line = told([row({ status: "miss", why: "position", position })], true, { pairs: [pair], reference: { a: ref }, captured: { a: got } } as unknown as Partial<SummaryInput>).corrections.join(); expect(line).toMatch(/240 ms in all/); expect(line).toMatch(/200/);
  });
});

describe.skipIf(!bins)("motion studio score: what a video pass may rest on", () => {
  const dir = workDir(); afterAll(dir.clean); type Draw = (p: Paint, t: number) => void; let n = 0;
  const card: Draw = (p) => p(120, 90, 120, 90, 230), clip = (o: Partial<RawClip>, draw: Draw) => rawClip(dir.path(`${n++}.mp4`), { secs: 2, ...o }, draw), still = (o: Partial<ScoreManifest["parts"][number]> = {}) => ({ name: "card", roi: [0.2, 0.3, 0.55, 0.7] as [number, number, number, number], method: "energy" as const, moves: [], ...o });
  const run = (reference: string, render: string, manifest: ScoreManifest, more: Partial<ScoreInput> = {}) => scoreVideos({ reference, render, manifest, ...more });
  const two = (at: number, end: number) => [{ id: "s1", startMs: 0, endMs: at }, { id: "s2", startMs: at, endMs: end }];

  it("writes no render over the reference", async () => {
    const reference = clip({}, card), link = dir.path("link.mp4"), before = readFileSync(reference); linkSync(reference, link);
    for (const out of [reference, link]) await expect(scorePage({ reference, manifest: { parts: [still()] }, render: { page: { html: "<p></p>" }, width: 480, height: 272, fps: 24 }, out })).rejects.toThrow(/over the reference/);
    expect(readFileSync(reference).equals(before)).toBe(true);
  });
  it("sees a flash that falls between two frames of a slow reference", async () => {
    const ref = clip({ fps: 5 }, card), r = await run(ref, clip({ fps: 10 }, (p, t) => { card(p, t); if (Math.abs(t - 1100) < 10) p(320, 200, 100, 50, 230); }), { parts: [still()] }); expect(r.verdict).toBe("miss"); expect(r.instructions.join()).toMatch(/not in the reference from 1100/);
    expect((await run(ref, clip({ fps: 10 }, card), { parts: [still()] })).verdict).toBe("pass");
  }, 60_000);
  it("does not miss what the reference first shows in its last frame", async () => {
    const late = (by: number): Draw => (p, t) => { card(p, t); if (t - by > 1950) p(320, 200, 100, 50, 230); }; expect((await run(clip({}, late(0)), clip({}, late(42)), { parts: [still()] })).verdict).toBe("pass");
    expect((await run(clip({}, card), clip({}, late(0)), { parts: [still()] })).verdict).toBe("miss"); expect((await run(clip({}, card), clip({}, (p, t) => { if (t < 1910) card(p, t); }), { parts: [still()] })).verdict).toBe("miss");
  }, 90_000);
  it("passes no shot of a picture of another shape, or that ends too soon", async () => {
    const ref = clip({}, card), wide = await run(ref, clip({ width: 272 }, (p) => p(68, 90, 68, 90, 230)), { shots: two(1000, 2000), parts: [still({ shot: "s1" }), still({ name: "again", shot: "s2" })] }); expect(wide.verdict).toBe("miss"); expect(wide.shots.map((s) => s.pass)).toEqual([false, false]);
    const short = await run(ref, clip({ secs: 1.7 }, card), { shots: two(1000, 2000), parts: [still({ shot: "s1" }), still({ name: "again", shot: "s2" })] }); expect(short.shots.map((s) => s.pass)).toEqual([true, false]);
  }, 60_000);
  it("keeps shots apart that meet at the last frame", async () => {
    const r = await run(clip({ secs: 1, fps: 25 }, card), clip({ secs: 1, fps: 25 }, card), { shots: two(960, 1000), parts: [still({ method: "box" })] }, { boxes: { reference: { card: every(40, 960) } } } as Partial<ScoreInput>);
    expect(r.rows.map((x) => [x.shot, x.status, x.listedMs])).toEqual([["s1", "unmeasured", [0, 960]], ["s2", "unmeasured", [960, 1000]]]);
  }, 60_000);
  it("takes the one pixel an odd size is padded by for no other shape", async () => {
    const odd = dir.path("odd.mp4"); ffmpeg("-f", "lavfi", "-i", "color=gray:s=361x1080:r=10:d=1,drawbox=100:300:120:200:white:fill,format=yuv444p", "-c:v", "libx264", odd); const even = dir.path("even.mp4"); ffmpeg("-i", odd, "-vf", "pad=362:1080,format=yuv420p", "-c:v", "libx264", even);
    const r = await run(odd, even, { parts: [still({ roi: [0.2, 0.2, 0.7, 0.5] })] }); expect(r.gates.shape).toMatchObject({ ok: true, reference: "361x1080", render: "362x1080" });
  }, 60_000);
  it("passes no shot after the differences it could keep ran out", async () => {
    const r = await run(clip({ secs: 12 }, card), clip({ secs: 12 }, (p, t) => { if (t < 10_000) for (let y = 0; y < 272; y += 8) for (let x = 0; x < 480; x += 8) p(x, y, 4, 4, 230); else { card(p, t); p(320, 200, 100, 50, 230); } }), { shots: two(10_000, 12_000), parts: [still({ shot: "s1" }), still({ name: "again", shot: "s2" })] });
    expect(r.frame.cut).toBe(true); expect(r.shots[1]!.pass).toBe(false);
  }, 90_000);
  it("starts a shot at the box measured in its first frame, whatever the rounding", async () => {
    const at = (f: number) => Math.round((f * 10_000) / 30) / 10, ref = Array.from({ length: 30 }, (_, f) => box(at(f), f ? 0.6 : 0.2)), file = clip({ secs: 1, fps: 30 }, (p, t) => p((t > 30 ? 0.6 : 0.2) * 480, 109, 96, 54, 230));
    const { scoreRun } = await import("../../src/motion-studio/score/run"), r = await scoreRun({ reference: file, render: file, manifest: { shots: two(1000 / 30, 1000), parts: [still({ method: "box", shot: "s2" })] }, boxes: { reference: { "s2/card": ref.slice(1) } } }, { "s2/card": ref.slice(1) }, { until: Date.now() + 60_000 });
    expect(r.rows[0]!.position).toMatchObject({ status: "pass", compared: 29 });
  }, 60_000);
});

describe("work side by side", () => {
  it("reads a long move in a tall video smaller, and any other as it always was", () => {
    const at = (width: number, height: number, frameMs: number, endMs: number) => widthFor([{ startMs: 0, endMs } as Question], { width, height, frameMs }, { frameMs }), size = (w: number) => 2 * w * 3 * w * (121_000 / (1000 / 60));
    expect([at(1920, 1080, 1000 / 60, 180_000), at(720, 2160, 1000 / 60, 30_000)]).toEqual([160, 160]); expect(size(160)).toBeGreaterThan(1e9); const w = at(720, 2160, 1000 / 60, 120_000); expect(w).toBeGreaterThan(100); expect(size(w)).toBeLessThan(6.1e8);
  });
  it("stops the other job when one fails, and waits for it to end", async () => {
    let ended = false; const run = together<[number, number]>(undefined, (signal) => [Promise.reject(Object.assign(new Error("first"), { reason: "failed" })), new Promise((_, no) => { signal.addEventListener("abort", () => setTimeout(() => { ended = true; no(Object.assign(new Error("stopped"), { reason: "cancelled" })); }, 50)); })]);
    await expect(run).rejects.toThrow("first"); expect(ended).toBe(true); expect(await together<[number, string]>(undefined, () => [Promise.resolve(1), Promise.resolve("a")])).toEqual([1, "a"]);
  });
});
