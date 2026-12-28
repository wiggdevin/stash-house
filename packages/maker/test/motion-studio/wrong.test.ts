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
const word = (x: number, y: number, letters: string, level = 250, k = 1): Draw => (p) => [...letters].forEach((c, i) => { const n = Number(c), at = x + i * 24 * k, bar = (dx: number, dy: number, w: number, h: number) => p(Math.round(at + dx * k), Math.round(y + dy * k), Math.max(2, Math.round(w * k)), Math.max(2, Math.round(h * k)), level); bar(0, 0, 4, 30); if (n & 1) bar(0, 0, 16, 5); if (n & 2) bar(0, 25, 16, 5); if (n & 4) bar(12, 0, 4, 30); if (n & 8) bar(0, 12, 16, 5); });
const all = (...d: Draw[]): Draw => (p, t) => d.forEach((x) => x(p, t));
const slide: Draw = (p, t) => p(40 + 160 * ramp(t, 400, 800), 200, 60, 40, 230);
/** Filmed: detail everywhere that never rests. */
const film = (seed = 0): Draw => (p, t) => { for (let j = 0; j * 8 < H; j++) for (let i = 0; i * 8 < W; i++) { const n = seed + j * 97 + i; p(i * 8, j * 8, 8, 8, 110 + 30 * grain(n) + 30 * Math.sin(t / 150 + 6.3 * grain(n + 7000))); } };
/** A framed film that rests, crosses to the right and rests again. */
const card: Draw = (p, t) => { const x = 40 + 260 * ramp(t, 700, 1000); for (let j = 0; j < 15; j++) for (let i = 0; i < 20; i++) { const n = j * 97 + i; p(x + i * 6, 40 + j * 6, 6, 6, 60 + 100 * grain(n) + 40 * Math.sin(t / 150 + 6.3 * grain(n + 7000))); } };
const flag: Draw = (p, t) => p(40 + 200 * ramp(t, 1200, 1500), 200, 60, 40, 230);

/** A picture that does not change and slides slowly all the time: no film, though every pixel of it goes on changing. */
const sliding = (seed: number): Draw => (p, t) => photo(60 + 0.02 * t, 60, 120, 90, seed)(p, t);
const ON_FILM = "it lies on film that is not the same in the two videos";

interface Case { name: string; ref: Draw; got: Draw; o?: Partial<RawClip>; /** The verdict, and what has to be said and of what. */ is: "miss" | "not_fully_measured"; says: RegExp }
export const cases: Case[] = [
  { name: "a still picture that is another picture", ref: all(slide, photo(280, 40, 120, 90, 1)), got: all(slide, photo(280, 40, 120, 90, 500)), is: "miss", says: /something shows that is not in the reference from 0 to 19\d\d ms, at the right/ },
  { name: "a still that slides and is another picture", ref: all(sliding(1), flag), got: all(sliding(500), flag), is: "miss", says: /something shows that is not in the reference from 0 to 19\d\d ms, at the left/ },
  { name: "other words at rest", ref: all(slide, word(280, 60, "57395", 250, 0.5)), got: all(slide, word(280, 60, "38653", 250, 0.5)), is: "not_fully_measured", says: /path: close by it does not look the same/ },
  { name: "something left standing where film was before it moved on", ref: all(card, flag), got: all(card, flag, (p, t) => { if (t > 1100) p(60, 60, 60, 60, 200); }), is: "miss", says: /something shows that is not in the reference from 1[01]\d\d to 19\d\d ms, at the top left \(x 1[0-9] to 25%/ },
  { name: "other words on film", ref: all(film(), word(150, 120, "57395")), got: all(film(), word(150, 120, "38653")), is: "not_fully_measured", says: /s1\.p1 \(measured\) path: close by it does not look the same/ },
  { name: "no words on film", ref: all(film(), word(150, 120, "57395")), got: film(), is: "miss", says: /s1\.p1 \(measured\): has no box at 48 of 48 times/ },
  { name: "words on film in another colour", ref: all(film(), word(150, 120, "57395")), got: all(film(), word(150, 120, "57395", 10)), is: "not_fully_measured", says: new RegExp(`s1\\.p1 \\(measured\\) path: ${ON_FILM}`) },
  { name: "words on film that the reference does not have", ref: all(film(), word(150, 120, "57395")), got: all(film(), word(150, 120, "57395"), word(150, 40, "38653")), is: "not_fully_measured", says: new RegExp(`open something on film: ${ON_FILM}`) },
  { name: "the right words on other film", ref: all(film(), word(150, 120, "57395")), got: all(film(900), word(150, 120, "57395")), is: "not_fully_measured", says: new RegExp(`s1\\.p1 \\(measured\\) path: ${ON_FILM}`) },
];

describe.skipIf(!bins)("motion studio score: renders that are plainly wrong", { timeout: 240_000 }, () => {
  const work = workDir(); afterAll(work.clean);
  const score = async (name: string, ref: Draw, got: Draw, o: Partial<RawClip> = {}) => {
    const reference = rawClip(work.path(`${name}-ref.mp4`), { secs: 2, ...o }, ref), video = rawClip(work.path(`${name}-got.mp4`), { secs: 2, ...o, crf: 20 }, got);
    const [measurement, made] = [await measureVideo(reference), await measureVideo(video)], r = await compareRender({ reference, measurement, spec: blank, video, made, layout: {} }, { until: Date.now() + 100_000 });
    const said = `${r.summary.verdict} ${JSON.stringify(r.score.counts)} ${measurement.shots.map((s) => `${s.kind}: ${s.parts.map((p) => p.kind)}, ${s.slots.length} slots`)}\n${r.score.instructions.join("\n")}\n${r.score.rows.filter((x) => x.status !== "pass").map((x) => `${x.part} ${x.what || "path"}: ${x.why}`).join("\n")}\n${r.score.gaps.map((g) => `${g.status} ${g.what}: ${g.reason}`).join("\n")}`; if (process.env.SHOW_TABLE) console.log(name, said.slice(0, 1400)); return { r, said };
  };
  it.concurrent.each(cases.map((c, i) => [c.name, c, i] as const))("%s", async (_, c, i) => {
    const bad = await score(`${i}-bad`, c.ref, c.got, c.o); expect(bad.r.summary.verdict, bad.said).toBe(c.is); expect(bad.said).toMatch(c.says);
    const good = await score(`${i}-good`, c.ref, c.ref, c.o); expect(good.r.summary.verdict, good.said).toBe("pass");
  });
});
