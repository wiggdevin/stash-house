import { afterAll, describe, expect, it } from "vitest";
import type { MotionStudioSpec } from "@stash/schema";
import { measureVideo } from "../../src/motion-studio/measure";
import { compareRender } from "../../src/motion-studio/score/spec";
import { bins, ramp, rawClip, workDir, type Paint, type RawClip } from "./fixture";

/** Renders that differ from their reference where a person sees it at once, scored the way a finished piece is: both videos measured, no manifest. None may pass, and the same clip encoded again always has to. */
const W = 480, H = 272;
type Draw = (p: Paint, t: number) => void;
const blank = { version: 1, width: W, height: H, durationMs: 2000, background: "#141414", html: '<div data-part="all"></div>', styles: {}, fit: {}, splits: {}, tracks: [], offsets: {}, slots: [], markers: [], interactions: [] } as unknown as MotionStudioSpec;
/** Fixed noise, from a number: a picture with detail everywhere. */
const grain = (n: number) => { const v = Math.sin(n * 127.1 + 311.7) * 43758.5453; return v - Math.floor(v); };
const photo = (x: number, y: number, w: number, h: number, seed: number, cell = 6): Draw => (p) => { for (let j = 0; j * cell < h; j++) for (let i = 0; i * cell < w; i++) p(x + i * cell, y + j * cell, cell, cell, 60 + 140 * grain(seed + j * 97 + i)); };
/** A line of writing made of bars, one digit per letter: which of its four strokes stand. */
const word = (x: number, y: number, letters: string, level = 250): Draw => (p) => [...letters].forEach((c, i) => { const n = Number(c), at = x + i * 24; p(at, y, 4, 30, level); if (n & 1) p(at, y, 16, 5, level); if (n & 2) p(at, y + 25, 16, 5, level); if (n & 4) p(at + 12, y, 4, 30, level); if (n & 8) p(at, y + 12, 16, 5, level); });
const all = (...d: Draw[]): Draw => (p, t) => d.forEach((x) => x(p, t));
const slide: Draw = (p, t) => p(40 + 160 * ramp(t, 400, 800), 200, 60, 40, 230);
/** Filmed: detail everywhere that never rests. */
const film = (seed = 0): Draw => (p, t) => { for (let j = 0; j * 8 < H; j++) for (let i = 0; i * 8 < W; i++) { const n = seed + j * 97 + i; p(i * 8, j * 8, 8, 8, 110 + 30 * grain(n) + 30 * Math.sin(t / 150 + 6.3 * grain(n + 7000))); } };
/** A framed film that rests, crosses to the right and rests again. */
const card: Draw = (p, t) => { const x = 40 + 260 * ramp(t, 700, 1000); for (let j = 0; j < 15; j++) for (let i = 0; i < 20; i++) { const n = j * 97 + i; p(x + i * 6, 40 + j * 6, 6, 6, 60 + 100 * grain(n) + 40 * Math.sin(t / 150 + 6.3 * grain(n + 7000))); } };
const flag: Draw = (p, t) => p(40 + 200 * ramp(t, 1200, 1500), 200, 60, 40, 230);

interface Case { name: string; ref: Draw; got: Draw; right?: Draw; o?: Partial<RawClip>; says?: RegExp }
export const cases: Case[] = [
  { name: "a still picture that is another picture", ref: all(slide, photo(280, 40, 120, 90, 1)), got: all(slide, photo(280, 40, 120, 90, 500)) },
  { name: "something left standing where film was before it moved on", ref: all(card, flag), got: all(card, flag, (p, t) => { if (t > 1100) p(60, 60, 60, 60, 200); }) },
  { name: "other words on film", ref: all(film(), word(150, 120, "57395")), got: all(film(), word(150, 120, "38653")), right: all(film(900), word(150, 120, "57395")) },
  { name: "no words on film", ref: all(film(), word(150, 120, "57395")), got: film() },
  { name: "words on film in another colour", ref: all(film(), word(150, 120, "57395")), got: all(film(), word(150, 120, "57395", 10)) },
];

describe.skipIf(!bins)("motion studio score: renders that are plainly wrong", { timeout: 120_000 }, () => {
  const work = workDir(); afterAll(work.clean);
  const score = async (name: string, ref: Draw, got: Draw, o: Partial<RawClip> = {}) => {
    const reference = rawClip(work.path(`${name}-ref.mp4`), { secs: 2, ...o }, ref), video = rawClip(work.path(`${name}-got.mp4`), { secs: 2, ...o, crf: 20 }, got);
    const [measurement, made] = [await measureVideo(reference), await measureVideo(video)], r = await compareRender({ reference, measurement, spec: blank, video, made, layout: {} }, { until: Date.now() + 100_000 });
    const said = `${r.summary.verdict} ${JSON.stringify(r.score.counts)} ${measurement.shots.map((s) => `${s.kind}: ${s.parts.map((p) => p.kind)}, ${s.slots.length} slots`)}\n${r.score.instructions.join("\n")}`; if (process.env.SHOW_TABLE) console.log(name, said.slice(0, 600)); return { r, said };
  };
  it.concurrent.each(cases.map((c, i) => [c.name, c, i] as const))("%s", async (_, c, i) => {
    const bad = await score(`${i}-bad`, c.ref, c.got, c.o); expect(bad.r.summary.verdict, bad.said).not.toBe("pass"); if (c.says) expect(bad.said).toMatch(c.says);
    const good = await score(`${i}-good`, c.ref, c.right ?? c.ref, c.o); expect(good.r.summary.verdict, good.said).toBe("pass");
  });
});
