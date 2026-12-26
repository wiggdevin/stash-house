import { linkSync, readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { pairParts } from "../../src/motion-studio/score/pair";
import { likenessAt, type RegionTrace } from "../../src/motion-studio/score/energy";
import { summarize, type SummaryInput } from "../../src/motion-studio/score/summary";
import { widthFor, type Question } from "../../src/motion-studio/score/guided";
import { runTool } from "../../src/clip/run";
import { together } from "../../src/motion-studio/together";
import type { MotionStudioSpec } from "@stash/schema";
import { readMotionMarkup } from "../../src/motion-studio/markup";
import { treeOf } from "../../src/motion-studio/score/names";
import { uncheckedOf } from "../../src/motion-studio/score/unchecked";
import { openVideo } from "../../src/motion-studio/measure/decode";
import { pathOf } from "../../src/motion-studio/score/boxes";
import { lookAt } from "../../src/motion-studio/score/looks";
import { scorePlan } from "../../src/motion-studio/score/plan";
import { PartBoxListsSchema } from "../../src/motion-studio/score/manifest";
import type { Measurement } from "../../src/motion-studio/measure";
import { ScoreManifestSchema, scorePage, scorePositions, scoreVideos, type BoxSample, type ScoreInput, type ScoreManifest, type ScoreRow } from "../../src/motion-studio/score";
import { bins, ffmpeg, rawClip, workDir, type Paint, type RawClip } from "./fixture";

const box = (t: number, x = 0.2, w = 0.2): BoxSample => ({ t, x, y: 0.4, w, h: 0.2 }), every = (step: number, to: number, x?: (t: number) => number) => Array.from({ length: Math.floor(to / step) + 1 }, (_, i) => box(i * step, x?.(i * step)));

describe("motion studio score: what a pass may rest on", () => {
  it("does not read a box between two samples that are far apart", () => {
    const p = scorePositions(every(40, 1000), [box(0), box(1000)], 40); expect(p.status).toBe("miss"); expect(p.missing).toBeGreaterThan(15);
  });
  it("finds a place inside the time tolerance that lies between two samples", () => {
    const way = (t: number) => 0.1 + Math.min(100, Math.max(0, t - 400)) * 0.0025, ref = every(40, 600, way), got = [...every(40, 600, (t) => way(t - 40)), box(460, way(420))].sort((a, b) => a.t - b.t);
    expect(scorePositions(ref, got, 40).status).toBe("pass"); expect(scorePositions(ref, every(40, 600, (t) => way(t - 120)), 40).status).toBe("miss");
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
  it("keeps the group when another part can stand in for its member at less cost", () => {
    const a = every(40, 400), whole = a.map((b) => ({ ...b, w: 0.4 })), got = { a, "a + b": whole, c: a.map((b) => ({ ...b, x: b.x + 0.025 })) }, ids = pairParts({ wanted: [{ key: "1", boxes: whole }, { key: "2", boxes: a }], got, frameMs: 40 }).map((p) => p.id); expect(ids).toEqual(["a + b", "c"]);
  });

  it("can hold a cut at every frame of the longest video", () => {
    const slot = { id: "slot1", box: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, startMs: 0, endMs: 0 }, shots = Array.from({ length: 10_800 }, (_, i) => ({ id: `s${i + 1}`, startMs: i * 16, endMs: (i + 1) * 16, kind: "footage", parts: [], slots: [{ ...slot, startMs: i * 16, endMs: (i + 1) * 16 }], unmeasured: [], camera: { moving: false, spans: [] } }));
    const { manifest } = scorePlan({ source: { frameMs: 16, durationMs: 172_800 }, shots } as unknown as Measurement); expect(manifest.parts).toHaveLength(10_800); expect(ScoreManifestSchema.safeParse(manifest).error?.issues).toBeUndefined();
  });
  it("takes no key that comes to more checks than can be held", () => {
    const shots = Array.from({ length: 10_800 }, (_, i) => ({ id: `s${i + 1}`, startMs: i * 16, endMs: (i + 1) * 16 })), parts = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `p${i}`, roi: [0, 0, 1, 1], method: "energy", moves: [] }));
    expect(ScoreManifestSchema.safeParse({ shots, parts: parts(5) }).success).toBe(true); expect(ScoreManifestSchema.safeParse({ shots, parts: parts(21_600) }).error?.issues.map((i) => i.message).join()).toMatch(/tie the parts to their shots/);
  });
  it("follows film that goes back and forth as one part, wherever it is", () => {
    const boxes = Array.from({ length: 1000 }, (_, i) => ({ t: i * 40, x: i % 2 ? 0.14 : 0.1, y: 0.1, w: 0.5, h: 0.5, opacity: 1, how: "seen" })), part = { id: "s1.p1", kind: "picture", box: { x: 0.1, y: 0.1, w: 0.54, h: 0.5 }, startMs: 0, endMs: 40_000, boxes, moves: [], unmeasured: [] };
    const plan = scorePlan({ source: { frameMs: 40, durationMs: 40_000 }, shots: [{ id: "s1", startMs: 0, endMs: 40_000, kind: "graphics", parts: [part], slots: [{ id: "s1.slot1", part: "s1.p1", box: part.box, startMs: 0, endMs: 40_000 }], unmeasured: [], camera: { moving: false, spans: [] } }] } as unknown as Measurement);
    const film = plan.manifest.parts.filter((p) => p.kind === "footage"); expect(film.map((p) => p.name)).toEqual(["s1.slot1: footage"]); expect(plan.boxes.reference["s1/s1.slot1: footage"]).toHaveLength(1000);
  });
  it("can hold film that comes in from far off screen", () => {
    const boxes = [-1.5, -1.1, -0.5, 0.1, 1.9, 2.4].map((x, i) => ({ t: i * 40, x, y: 0.1, w: 0.25, h: 0.5, opacity: 1 })), part = { id: "s1.p1", kind: "picture", boxes, moves: [], unmeasured: [] }, slot = { id: "s1.slot1", part: "s1.p1", box: { x: 0, y: 0.1, w: 1, h: 0.5 }, startMs: 0, endMs: 240 };
    const plan = scorePlan({ source: { frameMs: 40, durationMs: 240 }, shots: [{ id: "s1", startMs: 0, endMs: 240, kind: "graphics", parts: [part], slots: [slot], unmeasured: [], camera: { moving: false, spans: [] } }] } as unknown as Measurement), read = plan.boxes.reference["s1/s1.slot1: footage"]!;
    expect(PartBoxListsSchema.safeParse(plan.boxes.reference).error?.issues).toBeUndefined(); expect(read.map((b) => [b.t, b.x, Math.round(b.w * 100)])).toEqual([[40, -1, 15], [80, -0.5, 25], [120, 0.1, 25], [160, 1.9, 25]]);
  });

  const row = (o: Partial<ScoreRow>): ScoreRow => ({ part: "a", shot: null, method: "box", what: "", listedMs: [0, 1000], status: "pass", why: "", ...o });
  const told = (rows: ScoreRow[], checked = true, more: Partial<SummaryInput> = {}) => summarize({
    score: { verdict: "not_fully_measured", rows, areas: [], gaps: [], shots: [], instructions: [], frame: { checked, frames: 0, excluded: 0, cut: false }, gates: { duration: { ok: true, referenceMs: 1000, renderMs: 1000 }, shape: { ok: checked, reference: "1x1", render: "1x2" } } },
    plan: { manifest: { parts: [] }, boxes: { reference: {}, limits: {} }, gaps: [], footage: [], leftOut: [] }, pairs: [], captured: {}, reference: {}, limits: {}, spare: [], layout: {}, tree: { parts: [], drawn: () => true, text: () => false, group: () => null, moves: () => false, holders: () => [] }, frameMs: 40, diff: { cols: 0, rows: 0, cw: 1, ch: 1, pixels: 1, frameMs: 40, at: new Map() }, ...more,
  } as unknown as SummaryInput);
  it("counts no move as matched while the path it is on was not read", () => { expect(told([row({ what: "moves right" }), row({ status: "unmeasured", why: "x" })]).motion.moves).toEqual({ matched: 0, of: 1, notMeasured: 1 }); });
  it("counts no move as matched where the path has no boxes to compare", () => { expect(told([row({ what: "moves right" }), row({ status: "miss", why: "position" })]).motion.moves).toEqual({ matched: 0, of: 1, notMeasured: 1 }); });
  it("calls no picture right that was never compared, or that has to be looked at", () => {
    expect(told([], false).picture.ok).toBe(false); expect(told([]).picture.ok).toBe(true); expect(told([row({ status: "unmeasured", why: "it is another word, so compare it by eye" })]).picture).toEqual({ ok: false, faults: 0 });
  });
  it("says that wording is never checked, and names the parts whose moves were not timed", () => {
    const track = (id: string, part: string, prop: string, from: number, to: number) => ({ id, target: { part }, prop, keys: [{ t: from, v: 0 }, { t: to, v: 10 }], source: { status: "estimated" } });
    const spec = { version: 2, title: "t", width: 640, height: 360, durationMs: 2000, background: "#ffffff", html: '<div data-part="holder"><div data-part="mark"></div></div><p data-part="line" data-slot="copy"></p>', styles: { mark: { background: "#000000" }, line: { x: 0, y: 0, width: 90, height: 30 } }, fit: { line: { mode: "shrink" } }, splits: {}, offsets: {}, tracks: [track("in", "holder", "x", 100, 500), track("turn", "holder", "rotate", 900, 1400), track("up", "line", "y", 100, 500)], slots: [{ id: "copy", kind: "text", value: "Fast" }], markers: [], interactions: [] } as unknown as MotionStudioSpec, { markup } = readMotionMarkup(spec.html), tree = treeOf(spec, markup);
    const [words, moves, ...none] = uncheckedOf(spec, markup, tree, [row({ part: "mark", what: "moves right", listedMs: [110, 480] }), row({ part: "line, piece 1 of 2", what: "moves up", listedMs: [110, 480] }), row({ part: "mark" })]);
    expect(words).toMatch(/Wording is not checked.*Read every word/); expect(moves).toMatch(/moves of holder \(900 to 1400 ms\)\. /); expect(none).toEqual([]);
    // A move in many small steps is a move, also in jumps. One that only settles, or trembles, is none.
    const keys = (v: number[], ease?: string) => [{ ...track("x", "mark", "x", 0, 0), keys: v.map((x, i) => ({ t: 100 + i * 40, v: x, ...(ease ? { ease } : {}) })) }], notes = (tracks: object[], more: object = {}) => { const s = { ...spec, tracks, ...more } as unknown as MotionStudioSpec, { markup } = readMotionMarkup(s.html); return uncheckedOf(s, markup, treeOf(s, markup), []); }, steps = Array.from({ length: 21 }, (_, i) => i * 5);
    expect(notes(keys(steps))[1]).toMatch(/moves of mark \(100 to 900 ms\)/); expect(notes(keys(steps, "hold"))[1]).toMatch(/moves of mark \(140 to 900 ms\)/); expect(notes(keys([0, 95, 100, 98, 100]))[1]).toMatch(/moves of mark \(100 to 140 ms\)/);
    // Writing may be inside a picture.
    const picture = (kind: string) => notes([], { html: '<div data-part="mark"></div>', slots: [{ id: "art", kind }] }); expect(picture("image")).toEqual([words]); expect(picture("audio")).toEqual([]);
  });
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
  it("holds a frame of the slower video for as long as it shows, and no longer than the change to it", async () => {
    const level = (at: (t: number) => number): Draw => (p, t) => p(120, 90, 120, 90, at(t)), slow = clip({ fps: 5 }, level((t) => (t < 200 ? 60 : 230))), judge = (at: (t: number) => number) => run(slow, clip({ fps: 25 }, level(at)), { parts: [still()] });
    expect((await judge((t) => (t < 200 ? 60 : 230))).verdict).toBe("pass"); const grey = await judge((t) => (t < 200 ? 60 : Math.abs(t - 320) < 10 ? 145 : 230)); expect(grey.verdict).toBe("miss"); expect(grey.instructions.join()).toMatch(/320 to 3[26]0 ms/);
    const gone: Draw = (p, t) => { card(p, t); if (t < 200) for (let i = 0; i < 6; i++) p(300 + i * 16, 180, 6, 60, 230); }; expect((await run(clip({ fps: 5 }, gone), clip({ fps: 25 }, gone), { parts: [still()] })).verdict).toBe("pass");
  }, 90_000);
  it("excuses what comes at the end by the end of the reference, not by that of a shorter render", async () => {
    const late: Draw = (p, t) => { card(p, t); if (t >= 920) p(320, 200, 100, 50, 230); }, r = await run(clip({ secs: 1, fps: 25 }, late), clip({ secs: 0.96, fps: 25 }, card), { parts: [still()] }); expect(r.gates.duration.ok).toBe(true); expect(r.verdict).toBe("miss"); expect(r.instructions.join()).toMatch(/missing from the render from 920/);
  }, 60_000);
  it("reads no path whose reference boxes are further apart than the time tolerance", async () => {
    const file = clip({ secs: 1, fps: 25 }, card), boxes = (step: number) => ({ reference: { card: Array.from({ length: Math.floor(960 / step) + 1 }, (_, i) => ({ t: i * step, x: 0.25, y: 90 / 272, w: 0.25, h: 90 / 272 })) } }), { scoreRun } = await import("../../src/motion-studio/score/run");
    const at = (step: number) => scoreRun({ reference: file, render: file, manifest: { parts: [still({ method: "box" })] }, boxes: boxes(step) }, { card: boxes(40).reference.card }, { until: Date.now() + 60_000 }); expect((await at(40)).rows.map((r) => r.status)).toEqual(["pass"]); expect((await at(100)).rows).toMatchObject([{ status: "unmeasured", why: expect.stringContaining("further apart") }]);
  }, 60_000);
  it("looks at the same place too, where the box of the same thing was read otherwise", async () => {
    const letters: Draw = (p) => { for (let i = 0; i < 9; i++) p(100 + i * 16, 100 + ((i * 7) % 3) * 6, 4 + ((i * 5) % 4) * 3, 14, 230); }, file = clip({ secs: 1, fps: 25 }, letters), ref = await openVideo(file);
    const at = (x: number, w: number) => ({ t: 480, x: x / 480, y: 98 / 272, w: w / 480, h: 32 / 272 }), got = [0, 480, 960].map((t) => ({ ...at(110, 130), t }));
    const [same] = await lookAt([{ box: at(98, 144), got: pathOf(got, 40) }], ref, ref, {}); expect(same).toBeGreaterThan(0.95);
  }, 60_000);
  it("looks at any number of places, and spends little on one whose box grows out of shape", async () => {
    const strip = { x: 0, y: 100 / 272, w: 1, h: 6 / 272 }, file = clip({ secs: 1, fps: 25 }, (p) => p(100, 100, 10, 6, 230)), ref = await openVideo(file), blank = await openVideo(clip({ secs: 1, fps: 25 }, () => {})), grown = pathOf([0, 480, 960].map((t) => ({ t, x: 0, y: 0, w: 1, h: 1 })), 40);
    expect((await lookAt(Array.from({ length: 200_000 }, () => ({ box: { ...strip, t: -5 }, got: grown })), ref, ref, {})).every((v) => v === null)).toBe(true);
    const from = Date.now(), looks = await lookAt(Array.from({ length: 200 }, () => ({ box: { ...strip, t: 480 }, got: grown })), ref, blank, {}); expect(looks.every((v) => v !== null && v < 0.1)).toBe(true); expect(Date.now() - from).toBeLessThan(3000);
  }, 60_000);
  const film = (roi: [number, number, number, number]) => still({ name: "film", kind: "footage", roi });
  it("tells a difference on film also where no shot is listed", async () => {
    const reference = clip({ secs: 0.56, fps: 25 }, card), render = clip({ secs: 0.56, fps: 25 }, (p, t) => { card(p, t); if (t >= 320) p(320, 200, 100, 50, 230); }), manifest = { shots: [{ id: "s1", startMs: 0, endMs: 240 }], parts: [still({ shot: "s1" }), film([0.6, 0.65, 0.95, 0.98])] };
    const r = await run(reference, render, manifest); expect(r.verdict).toBe("not_fully_measured"); expect(r.gaps).toMatchObject([{ what: "something on film", status: "open", startMs: 320 }]);
    expect((await run(reference, render, manifest, { shots: ["s1"] })).verdict).toBe("pass");
  }, 60_000);
  it("lets film speak for what could not be read only where it is at that time", async () => {
    const file = clip({ secs: 1, fps: 25 }, card), at = (t: number) => ({ t, x: 0.1 + 0.55 * Math.min(1, Math.max(0, (t - 200) / 600)), y: 0.7, w: 0.25, h: 0.2 }), path = Array.from({ length: 25 }, (_, i) => at(i * 40));
    const unread = (startMs: number, endMs: number) => ({ what: "x", reason: "y", startMs, endMs, box: { x: 0.12, y: 0.75, w: 0.1, h: 0.1 } }), r = await run(file, file, { parts: [still(), film([0.1, 0.7, 0.9, 0.9])] }, { boxes: { reference: { film: path } }, gaps: [unread(400, 600), unread(0, 160), unread(80, 80)] });
    expect(r.gaps.map((g) => g.status)).toEqual(["open", "excluded", "excluded"]); expect(r.verdict).toBe("not_fully_measured");
  }, 60_000);
  it("calls a part no miss for its look alone where all that differs is film", async () => {
    const other: Draw = (p) => { for (let i = 0; i < 6; i++) p(110 + i * 24, 90, 12, 90, 230); }, reference = clip({ secs: 1, fps: 25 }, card), over = film([0.15, 0.25, 0.6, 0.75]);
    const r = await run(reference, clip({ secs: 1, fps: 25 }, other), { parts: [still(), over] }); expect(r.rows[0]).toMatchObject({ part: "card", status: "unmeasured", why: expect.stringMatching(/lies on film/) }); expect(r.verdict).toBe("not_fully_measured");
    const beside = await run(reference, clip({ secs: 1, fps: 25 }, (p, t) => { other(p, t); p(110, 60, 140, 20, 230); }), { parts: [still({ roi: [0.2, 0.2, 0.55, 0.7] }), film([0.15, 0.32, 0.6, 0.75])] }); expect(beside.rows[0]).toMatchObject({ part: "card", status: "miss", why: "looks" });
  }, 60_000);
  it("ends every shot but the last one where the next begins", async () => {
    const uneven = (name: string, more = "") => { const file = dir.path(name); ffmpeg("-f", "lavfi", "-i", `color=gray:s=480x272:r=25:d=1.04,drawbox=120:90:120:90:white:fill${more},settb=1/1000,setpts='min(N*40,990)'`, "-fps_mode", "vfr", "-enc_time_base", "1/1000", "-c:v", "libx264", "-bf", "0", "-crf", "12", "-pix_fmt", "yuv420p", "-video_track_timescale", "1000", "-bsf:v", "setts=duration=if(eq(N\\,25)\\,10\\,DURATION)", file); return file; };
    const r = await run(uneven("plain.mp4"), uneven("mark.mp4", ",drawbox=320:200:100:50:white:fill:enable='gte(n,25)'"), { shots: two(990, 1030), parts: [still({ shot: "s1" }), still({ name: "again", shot: "s2" })] }); expect(r.rows.map((x) => x.listedMs)).toEqual([[0, 990], [990, expect.any(Number)]]); expect(r.areas.map((a) => a.shot)).toEqual(["s2"]);
  }, 60_000);
  it("calls nothing checked when it compared no frame", async () => {
    const file = clip({}, card), r = await run(file, file, { shots: two(10, 2000), parts: [still({ shot: "s1" }), still({ name: "again", shot: "s2" })] }, { shots: ["s1"] }); expect(r.frame).toMatchObject({ frames: 0, checked: false }); expect(r.verdict).toBe("not_fully_measured");
  }, 60_000);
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
  it("ends a cancelled program at once, also one that does not listen", async () => {
    const stop = new AbortController(); let at = 0;
    const run = runTool(process.execPath, ["-e", "process.on('SIGTERM',()=>{});console.log('up');setTimeout(()=>{},5000)"], { timeoutMs: 20_000, signal: stop.signal, onStdout: () => { at = Date.now(); stop.abort(); } });
    await expect(run).rejects.toMatchObject({ reason: "aborted" }); expect(at).toBeGreaterThan(0); expect(Date.now() - at).toBeLessThan(2000);
  }, 20_000);
  it("reads a long move in a tall video smaller, and any other as it always was", () => {
    const at = (width: number, height: number, frameMs: number, endMs: number) => widthFor([{ startMs: 0, endMs } as Question], { width, height, times: Array.from({ length: Math.ceil((endMs + 500) / frameMs) }, (_, i) => i * frameMs) }, { times: [] }), size = (w: number) => 2 * w * 3 * w * (121_000 / (1000 / 60));
    expect([at(1920, 1080, 1000 / 60, 180_000), at(720, 2160, 1000 / 60, 30_000)]).toEqual([160, 160]); expect(size(160)).toBeGreaterThan(1e9); const w = at(720, 2160, 1000 / 60, 120_000); expect(w).toBeGreaterThan(100); expect(size(w)).toBeLessThan(6.1e8);
  });
  it("takes a video of one frame, and counts frames that lie close together", () => {
    const at = (times: number[]) => widthFor([{ startMs: 0, endMs: 1000 } as Question], { width: 720, height: 2160, times }, { times: [0] }); expect(at([0])).toBe(160); expect(at(Array.from({ length: 9000 }, (_, i) => i / 9))).toBeLessThan(110);
  });
  it("stops the other job when one fails, and waits for it to end", async () => {
    let ended = false; const run = together<[number, number]>(undefined, (signal) => [Promise.reject(Object.assign(new Error("first"), { reason: "failed" })), new Promise((_, no) => { signal.addEventListener("abort", () => setTimeout(() => { ended = true; no(Object.assign(new Error("stopped"), { reason: "cancelled" })); }, 50)); })]);
    await expect(run).rejects.toThrow("first"); expect(ended).toBe(true); expect(await together<[number, string]>(undefined, () => [Promise.resolve(1), Promise.resolve("a")])).toEqual([1, "a"]);
  });
});
