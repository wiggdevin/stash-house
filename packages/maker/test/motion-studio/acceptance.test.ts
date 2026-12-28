import { afterAll, describe, expect, it } from "vitest";
import { scoreVideos, type ScoreInput, type ScoreManifest, type ScoreVerdict } from "../../src/motion-studio/score";
import { bins, ffmpeg, ramp, rawClip, workDir, type Paint, type RawClip } from "./fixture";

const W = 480, H = 272, FRAME = 1000 / 24, FULL: [number, number, number, number] = [0, 0, 1, 1];
type Draw = (p: Paint, t: number) => void;
const move = (startMs: number, endMs: number, what = "move") => ({ what, startMs, endMs });
const part = (o: Partial<ScoreManifest["parts"][number]> = {}) => ({ name: "box", roi: FULL, method: "energy" as const, moves: [move(400, 800)], ...o });
/** A box that slides a third of the frame to the right between 400 and 800 ms. */
const slide = (dx = 0, late = 0, level = 230): Draw => (p, t) => p(120 + 160 * ramp(t - late, 400, 800) + dx, 90, 120, 90, level);
const bounce = (reach: number): Draw => (p, t) => p(180 + reach * Math.sin(Math.PI * ramp(t, 400, 800)), 90, 120, 90, 230);
const second = (late = 0): Draw => (p, t) => { slide()(p, t); p(20 + 300 * ramp(t - late, 1000, 1500), 220, 80, 40, 200); };
const lit = (from: number, to: number, level = 230, base = 20): Draw => (p, t) => p(120, 90, 120, 90, t >= from && t < to ? level : base);
const change = (at: number, until = Infinity): Draw => (p, t) => p(120, 90, 240, 90, t >= at && t < until ? 230 : 90);
const cutKey: ScoreManifest = { parts: [part({ method: "cut", roi: [0.2, 0.3, 0.8, 0.7], moves: [move(958, 1000)] })] }, one: ScoreManifest = { parts: [part()] };
const shots = [{ id: "s1", startMs: 0, endMs: 1000 }, { id: "s2", startMs: 1000, endMs: 2000 }];

interface Case { name: string; ref: [Draw, Partial<RawClip>?]; got: [Draw, Partial<RawClip>?]; key?: ScoreManifest; more?: Partial<ScoreInput>; verdict: ScoreVerdict; /** Must be named in what the maker reads. */ says?: RegExp }
const S = slide(), still = lit(0, Infinity), cases: Case[] = [
  { name: "the same clip", ref: [S], got: [S], verdict: "pass" },
  { name: "encoded again at a low quality", ref: [S], got: [S, { crf: 30 }], verdict: "pass" },
  { name: "softer edges", ref: [S], got: [S, { filter: "gblur=sigma=1.2" }], verdict: "pass" },
  { name: "a different look: another grey", ref: [S], got: [slide(0, 0, 140)], verdict: "miss", says: /looks different|missing/ },
  { name: "shifted 2%", ref: [S], got: [slide(W * 0.02)], verdict: "pass" },
  { name: "shifted 5%", ref: [S], got: [slide(W * 0.05)], verdict: "miss", says: /5\.\d% of the frame too far right/ },
  { name: "shifted 10%", ref: [S], got: [slide(W * 0.1)], verdict: "miss", says: /(9\.\d|10\.\d)% of the frame too far right/ },
  { name: "travels 2% less far", ref: [bounce(120)], got: [bounce(120 - W * 0.02)], verdict: "pass" },
  { name: "goes left instead of right and back", ref: [bounce(120)], got: [bounce(-120)], verdict: "miss", says: /too far left/ },
  { name: "one frame late", ref: [S], got: [slide(0, FRAME)], verdict: "pass" },
  { name: "two frames late at 30 fps", ref: [S, { fps: 30 }], got: [slide(0, 2000 / 30), { fps: 30 }], verdict: "pass" },
  { name: "four frames late", ref: [S], got: [slide(0, 4 * FRAME)], verdict: "miss", says: /starts 1\d\d ms late/ },
  { name: "ends one frame early", ref: [S], got: [S, { secs: 2 - FRAME / 1000 }], verdict: "pass" },
  { name: "ends 0.8 s early", ref: [S], got: [S, { secs: 1.2 }], verdict: "miss", says: /ends 7\d\d ms early/ },
  { name: "a second animation, not listed, one frame late", ref: [second()], got: [second(FRAME)], key: { parts: [part({ roi: [0, 0.2, 1, 0.75] })] }, verdict: "pass" },
  { name: "a second animation, not listed, missing", ref: [second()], got: [S], key: { parts: [part({ roi: [0, 0.2, 1, 0.75] })] }, verdict: "miss", says: /missing from the render.*at the bottom/ },
  { name: "two shots, both with evidence", ref: [second()], got: [second()], key: { shots, parts: [part({ shot: "s1" }), part({ name: "bar", shot: "s2", moves: [move(1000, 1500)] })] }, verdict: "pass" },
  { name: "two shots, the second with no parts", ref: [S], got: [S], key: { shots, parts: [part({ shot: "s1" })] }, verdict: "not_fully_measured", says: /Shot s2: nothing/ },
  { name: "a part that should stay still, encoded again", ref: [still], got: [still, { crf: 30 }], key: { parts: [part({ moves: [] })] }, verdict: "pass" },
  { name: "a flash in a part that should stay still", ref: [still], got: [(p, t) => p(120, 90, 120, 90, t > 1150 && t < 1550 ? 20 : 230)], key: { parts: [part({ moves: [] })] }, verdict: "miss", says: /missing from the render from 1[12]\d\d to 1[45]\d\d ms/ },
  { name: "an extra flash", ref: [S], got: [(p, t) => { S(p, t); if (t > 1300 && t < 1450) p(0, 0, W, H, 230); }], verdict: "miss", says: /not in the reference/ },
  { name: "an extra flash of one frame", ref: [S], got: [(p, t) => { S(p, t); if (t > 1300 && t < 1335) p(0, 0, W, H, 230); }], verdict: "miss", says: /not in the reference/ },
  { name: "a moving mark of 0.6% of the width that is missing", ref: [(p, t) => { S(p, t); p(300 + t / 20, 220, 3, 3, 230); }], got: [S], verdict: "miss", says: /missing from the render.*at the bottom/ },
  { name: "a pointer in the ground's own white, missing from a card", ref: [(p, t) => { p(0, 0, W, H, 235); S(p, t); p(0, 0, W, 80, 90); p(200 + t / 20, 40, 5, 5, 235); }], got: [(p, t) => { p(0, 0, W, H, 235); S(p, t); p(0, 0, W, 80, 90); }], verdict: "miss", says: /^(?![^]*not in the reference)[^]*missing from the render/ },
  { name: "a cut one frame late", ref: [change(1000)], got: [change(1000 + FRAME - 1)], key: cutKey, verdict: "pass" },
  { name: "a one-frame flash instead of a cut", ref: [change(1000)], got: [change(1000, 1040)], key: cutKey, verdict: "miss", says: /looks different from the reference from 10\d\d to 19\d\d ms/ },
  { name: "a part that goes one frame late", ref: [lit(0, 1000)], got: [lit(0, 1000 + FRAME)], key: { parts: [part({ method: "cut", moves: [move(958, 1000)] })] }, verdict: "pass" },
  { name: "a part that lingers when it should be gone", ref: [lit(0, 1000)], got: [lit(0, 1500)], key: { parts: [part({ method: "cut", moves: [move(958, 1000)] })] }, verdict: "miss", says: /not in the reference from 1\d\d\d to 1[45]\d\d ms/ },
  { name: "the same picture at twice the size", ref: [S], got: [S, { filter: "scale=960:544" }], verdict: "pass" },
  { name: "a frame of another shape", ref: [S], got: [(p, t) => p(120 + 160 * ramp(t, 400, 800), 180, 120, 180, 230), { height: H * 2 }], verdict: "miss", says: /shape/ },
  { name: "two cuts 120 ms apart against itself", ref: [(p, t) => p(120, 90, 240, 90, t >= 1120 ? 230 : t >= 1000 ? 90 : 60)], got: [(p, t) => p(120, 90, 240, 90, t >= 1120 ? 230 : t >= 1000 ? 90 : 60)], key: { parts: [part({ method: "cut", roi: [0.2, 0.3, 0.8, 0.7], moves: [move(958, 1000), move(1083, 1125, "second")] })] }, verdict: "pass" },
  { name: "one of two close cuts missing", ref: [(p, t) => p(120, 90, 240, 90, t >= 1120 ? 230 : t >= 1000 ? 90 : 60)], got: [(p, t) => p(120, 90, 240, 90, t >= 1000 ? 230 : 60)], key: { parts: [part({ method: "cut", roi: [0.2, 0.3, 0.8, 0.7], moves: [move(958, 1000), move(1083, 1125, "second")] })] }, verdict: "miss", says: /nothing changes here/ },
  { name: "a move that never happens", ref: [S], got: [S], key: { parts: [part({ moves: [move(400, 800), move(950, 1000, "not real")] })] }, verdict: "not_fully_measured", says: /not measured/ },
  { name: "an unread place that goes on to the end, with footage only at the start", ref: [S], got: [S], more: { gaps: [{ what: "a faint change", reason: "no part explains it", startMs: 1200, box: { x: 0, y: 0, w: 0.1, h: 0.1 } }], reused: [{ roi: [0, 0, 0.1, 0.1], startMs: 0, endMs: 100 }] }, verdict: "not_fully_measured", says: /a faint change/ },
  { name: "an unread place that starts as the footage ends", ref: [S], got: [S], more: { gaps: [{ what: "a faint change", reason: "no part explains it", startMs: 1200, endMs: 1240, box: { x: 0, y: 0, w: 0.1, h: 0.1 } }], reused: [{ roi: [0, 0, 0.1, 0.1], startMs: 0, endMs: 1200 }] }, verdict: "not_fully_measured", says: /a faint change/ },
  { name: "an unread place of one frame at the start", ref: [S], got: [S], more: { gaps: [{ what: "a faint change", reason: "no part explains it", startMs: 0, endMs: 0, box: { x: 0, y: 0, w: 0.1, h: 0.1 } }] }, verdict: "not_fully_measured", says: /a faint change/ },
  { name: "a region the measuring step could not read", ref: [S], got: [S], more: { gaps: [{ what: "a faint change", reason: "no part explains it", startMs: 1200, endMs: 1500, box: { x: 0, y: 0, w: 0.2, h: 0.2 } }] }, verdict: "not_fully_measured", says: /a faint change/ },
];
const sampled = Array.from({ length: 48 }, (_, f) => ({ t: f * FRAME, x: (120 + 160 * ramp(f * FRAME, 400, 800)) / W, y: 90 / H, w: 120 / W, h: 90 / H }));
for (const [name, got, slice] of [["a blank render with good boxes supplied", () => undefined, 48], ["good boxes supplied for a part that should be gone", S, 30]] as [string, Draw, number][])
  cases.push({ name, ref: [S], got: [got], key: { parts: [part({ method: "box" })] }, more: { boxes: { reference: { box: sampled.slice(0, slice) }, render: { box: sampled } } }, verdict: got === S ? "not_fully_measured" : "miss", says: got === S ? /not taken from this render/ : /missing from the render/ });

describe.skipIf(!bins)("motion studio score: acceptance table", { timeout: 120_000 }, () => {
  const work = workDir(); afterAll(work.clean);
  it.concurrent.each(cases.map((c, i) => [c.name, c, i] as const))("%s", async (_, c, i) => {
    const make = (side: string, [draw, o]: Case["ref"]) => rawClip(work.path(`${i}-${side}.mp4`), { secs: 2, ...o }, draw);
    const r = await scoreVideos({ reference: make("ref", c.ref), render: make("got", c.got), manifest: c.key ?? one, ...c.more }), said = r.instructions.join("\n");
    if (process.env.SHOW_TABLE) console.log(`${r.verdict.padEnd(18)} | ${c.name} | ${said.replace(/\n/g, " / ").slice(0, 420)}`);
    expect(r.verdict, said).toBe(c.verdict); expect(r.pass).toBe(c.verdict === "pass"); if (c.says) expect(said).toMatch(c.says);
  });
  it("lets an odd frame size be padded to an even one", async () => {
    const a = rawClip(work.path("odd-ref.mp4"), { secs: 2 }, S); ffmpeg("-i", a, "-vf", "scale=161:91,format=rgb24", "-c:v", "libx264rgb", "-crf", "8", work.path("odd.mp4")); ffmpeg("-i", work.path("odd.mp4"), "-vf", "pad=162:92,format=yuv420p", "-c:v", "libx264", "-crf", "12", work.path("even.mp4"));
    const r = await scoreVideos({ reference: work.path("odd.mp4"), render: work.path("even.mp4"), manifest: one }); expect(r.instructions).toEqual([]); expect(r.verdict).toBe("pass");
  });
});
