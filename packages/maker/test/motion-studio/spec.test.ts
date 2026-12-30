// Scoring a spec with no manifest: its render is measured as the reference was, and the page's own layout names what was measured.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MotionStudioSpec } from "@stash/schema";
import { capturePartBoxes, exportMp4, withMotionPage } from "../../src/motion-studio/frames";
import { measureVideo, type Measurement } from "../../src/motion-studio/measure";
import { PLAN_LIMITS, scorePlan, scoreSpec, specMotionKept, specPage, type BoxSample, type SpecScore } from "../../src/motion-studio/score";
import { openVideo } from "../../src/motion-studio/measure/decode";
import { readGuided } from "../../src/motion-studio/score/guided";
import { gather, pairParts, TOGETHER } from "../../src/motion-studio/score/pair";
import { scoreRun } from "../../src/motion-studio/score/run";
import { canRender, ffmpeg, ramp, rawClip, workDir } from "./fixture";

type Track = MotionStudioSpec["tracks"][number]; type Styles = MotionStudioSpec["styles"];
interface Twist { /** px and ms added to one part's own path. */ shift?: Record<string, [number, number]>; shadows?: boolean; late?: Record<string, number>; without?: string[]; fills?: Record<string, string>; x?: Record<string, number>; copy?: string; twin?: string; /** The line as three parts of its own, with this much between their starts. */ words?: number }
const FILLS: Record<string, string> = { banner: "#1f6feb", badge: "#d1495b", "tile-one": "#0f766e", "tile-two": "#b45309", "card-a": "#334155", "card-b": "#7c3aed", "card-c": "#15803d" };
/** Where each word of the line starts, in px. Read from the page, because the font it falls back on, and so the width of its words, differs from one system to the next. */
let wordsAt: number[] = [];
/** One small ad: a banner and a badge that travel, two like tiles that drop one after the other, a line that arrives word by word, and a row of cards in a window. */
function ad(t: Twist = {}): MotionStudioSpec {
  const gone = new Set(t.without), at = (id: string, x: number, y: number, w: number, h: number) => ({ position: "absolute" as const, left: (t.x?.[id] ?? x) + (t.shift?.[id]?.[0] ?? 0), top: y + (t.shift?.[id]?.[1] ?? 0), width: w, height: h, ...(FILLS[id] ? { background: t.fills?.[id] ?? FILLS[id]! } : {}) });
  const styles: Styles = {
    banner: at("banner", 30, 24, 130, 44), badge: at("badge", 60, 270, 64, 64), "tile-one": at("tile-one", 480, 90, 50, 50), "tile-two": at("tile-two", 560, 90, 50, 50),
    line: { position: "absolute", left: 180, top: 180, width: 280, height: 40, fontSize: 30, fontWeight: 700, color: "#111827" },
    row: { position: "absolute", left: 200, top: 250, width: 400, height: 90, overflow: "hidden" }, "card-a": at("card-a", 10, 10, 110, 70), "card-b": at("card-b", 150, 10, 110, 70), "card-c": at("card-c", 290, 10, 110, 70),
  };
  const move = (id: string, prop: Track["prop"], from: number, to: number, a: number, b: number): Track => { const by = t.late?.[id] ?? 0; return { id: `${id}-${prop}`, target: { part: id }, prop, keys: [{ t: a + by, v: from }, { t: b + by, v: to, ease: [0.4, 0, 0.2, 1] }], source: { status: "estimated" } }; };
  const tracks = [
    move("banner", "x", 0, 360, 300, 900), move("badge", "y", 0, -130, 1200, 1700), move("tile-one", "y", 0, 90, 500, 1000), move("tile-two", "y", 0, 90, 1400, 1900), ...["card-a", "card-b", "card-c"].map((c) => move(c, "x", 0, -140, 1000, 1600)),
    { id: "words", target: { group: "line" }, prop: "opacity", keys: [{ t: 200 + (t.late?.line ?? 0), v: 0 }, { t: 400 + (t.late?.line ?? 0), v: 1, ease: "linear" }], stagger: { eachMs: 300 }, source: { status: "estimated" } } as Track,
  ].filter((k) => !gone.has("part" in k.target ? k.target.part : k.target.group));
  if (t.words !== undefined) { gone.add("line"); tracks.splice(tracks.findIndex((k) => k.id === "words"), 1); ["one", "two", "three"].forEach((n, i) => { styles[`word-${n}`] = { position: "absolute", left: wordsAt[i]!, top: 180, width: 90, height: 40, fontSize: 30, fontWeight: 700, color: "#111827" }; if (!gone.has(`word-${n}`)) tracks.push(move(`word-${n}`, "opacity", 0, 1, 200 + i * t.words!, 400 + i * t.words!)); }); }
  if (t.shadows) for (const id of ["banner", "badge", "tile-one"]) if (styles[id]) styles[id].shadows = [{ x: 0, y: 8, blur: 24, color: "#00000059" }];
  if (t.twin) { styles[`${t.twin}-again`] = { ...styles[t.twin]! }; tracks.push(...tracks.filter((k) => "part" in k.target && k.target.part === t.twin).map((k) => ({ ...k, id: `${k.id}-again`, target: { part: `${t.twin}-again` } }))); }
  const box = (id: string) => (gone.has(id) ? "" : `<div data-part="${id}"></div>`); for (const id of gone) delete styles[id];
  return {
    version: 2, title: "Small ad", width: 640, height: 360, durationMs: 2400, background: "#ffffff", styles, tracks,
    html: `${t.twin ? box(`${t.twin}-again`) : ""}${["banner", "badge", "tile-one", "tile-two"].map(box).join("")}${t.words !== undefined ? ["one", "two", "three"].map((n, i) => gone.has(`word-${n}`) ? "" : `<p data-part="word-${n}">${["Fresh", "bread", "daily"][i]}</p>`).join("") : gone.has("line") ? "" : '<p data-part="line" data-slot="line"></p>'}<div data-part="row">${["card-a", "card-b", "card-c"].map(box).join("")}</div>`,
    fit: t.words !== undefined ? Object.fromEntries(["one", "two", "three"].filter((n) => !gone.has(`word-${n}`)).map((n) => [`word-${n}`, { mode: "wrap" as const }])) : gone.has("line") ? {} : { line: { mode: "shrink" } }, splits: gone.has("line") ? {} : { line: { by: "words" } }, offsets: {}, brand: { name: "Bakery", colors: {}, fonts: {} }, slots: gone.has("line") ? [] : [{ id: "line", kind: "text", value: t.copy ?? "Fresh bread daily" }], markers: [], interactions: [],
    report: { recreated: ["All of it"], reused: [], notRecreated: [], confidence: "high" },
  };
}

interface Wrong { late?: string; hide?: string; without?: string; aside?: string }
/** What the measuring does not cut as the page does: a stretched line that it reads as letters, leaves that lie over each other and join into one shape, and a panel nearly as light as the ground. */
function deck(o: Wrong = {}): MotionStudioSpec {
  const off = (id: string) => (o.aside === id ? 64 : 0), by = (id: string) => (o.late === id ? 300 : 0), at = (id: string, x: number, y: number, w: number, h: number, background?: string) => ({ position: "absolute" as const, left: x + off(id), top: y, width: w, height: h, ...(background ? { background } : {}), ...(o.hide === id ? { opacity: 0 } : {}) });
  const styles: Styles = { price: { x: 30 + off("price"), y: 30, width: 300, height: 90, fontWeight: 900, color: "#111827", ...(o.hide === "price" ? { opacity: 0 } : {}) }, "leaf-1": at("leaf-1", 400, 60, 90, 130, "#be185d"), "leaf-2": at("leaf-2", 400, 60, 90, 130, "#1d4ed8"), "leaf-3": at("leaf-3", 400, 60, 90, 130, "#15803d"), pale: at("pale", 40, 220, 200, 90, "#eef0f3") };
  const move = (id: string, prop: Track["prop"], from: number, to: number, a: number, b: number): Track => ({ id: `${id}-${prop}`, target: { part: id }, prop, keys: [{ t: a + by(id), v: from }, { t: b + by(id), v: to, ease: [0.2, 0.8, 0.2, 1] }], source: { status: "estimated" } });
  const tracks = [move("price", "width", 40, 300, 300, 900), move("leaf-1", "x", 0, -70, 500, 1000), move("leaf-3", "x", 0, 90, 700, 1200), move("pale", "x", -300, 0, 400, 1000)].filter((t) => !("part" in t.target) || t.target.part !== o.without);
  for (const id of o.without ? [o.without] : []) delete styles[id]; const ids = ["leaf-1", "leaf-2", "leaf-3", "pale"].filter((id) => id !== o.without);
  return { version: 2, title: "Deck", width: 640, height: 360, durationMs: 2000, background: "#ffffff", styles, tracks, html: `<p data-part="price" data-slot="price"></p>${ids.map((id) => `<div data-part="${id}"></div>`).join("")}`, fit: { price: { mode: "stretch" } }, splits: {}, offsets: {}, brand: { name: "Bakery", colors: {}, fonts: {} }, slots: [{ id: "price", kind: "text", value: "Only 2.40" }], markers: [], interactions: [], report: { recreated: ["All of it"], reused: [], notRecreated: [], confidence: "high" } };
}

const FRAME = 1000 / 30;
/** A box that goes from one place to another between two times, and rests before and after. */
const path = (x0: number, x1: number, y: number, o: { a?: number; b?: number; w?: number; from?: number; to?: number } = {}): BoxSample[] => { const { a = 500, b = 1000, w = 0.1, from = 0, to = 2000 } = o; return Array.from({ length: 61 }, (_, i) => i * FRAME).filter((t) => t >= from && t <= to).map((t) => { const p = Math.min(1, Math.max(0, (t - a) / (b - a))); return { t, x: x0 + (x1 - x0) * p, y, w, h: 0.1 }; }); };
const ids = (wanted: Record<string, BoxSample[]>, got: Record<string, BoxSample[]>) => Object.fromEntries(pairParts({ wanted: Object.entries(wanted).map(([key, boxes]) => ({ key, boxes })), got, frameMs: FRAME }).map((f) => [f.key, f.id]));

describe("pairing measured parts with the page's own", () => {
  it("pairs by path, whatever the names and the order, and also when a part is off or late", () => {
    const wanted = { a: path(0.1, 0.6, 0.1), b: path(0.1, 0.6, 0.4), c: path(0.7, 0.7, 0.7) };
    expect(ids(wanted, { three: path(0.7, 0.7, 0.7), one: path(0.1, 0.6, 0.1), two: path(0.1, 0.6, 0.4) })).toEqual({ a: "one", b: "two", c: "three" });
    expect(ids(wanted, { three: path(0.7, 0.7, 0.7), one: path(0.2, 0.7, 0.1), two: path(0.1, 0.6, 0.4, { a: 800, b: 1300 }) })).toEqual({ a: "one", b: "two", c: "three" });
  });
  it("gives a measured part nothing rather than another part's partner", () => {
    expect(ids({ a: path(0.1, 0.6, 0.1), b: path(0.1, 0.6, 0.4) }, { one: path(0.1, 0.6, 0.1) })).toEqual({ a: "one", b: null });
    expect(ids({ a: path(0.1, 0.1, 0.1) }, { far: path(0.6, 0.6, 0.6) })).toEqual({ a: null });
  });
  it("says when another part fits as well, and not when it belongs elsewhere", () => {
    const one = path(0.1, 0.6, 0.1), fit = pairParts({ wanted: [{ key: "a", boxes: one }], got: { x: one, y: one }, frameMs: FRAME })[0]!;
    expect([fit.id, ...fit.also].sort()).toEqual(["x", "y"]);
    expect(pairParts({ wanted: [{ key: "a", boxes: one }, { key: "b", boxes: path(0.1, 0.6, 0.4) }], got: { x: one, y: path(0.1, 0.6, 0.4) }, frameMs: FRAME }).map((f) => f.also)).toEqual([[], []]);
  });
  it("puts pieces together that make up one measured part, and only then", () => {
    const line = path(0.1, 0.1, 0.5, { w: 0.4 }), left = path(0.1, 0.1, 0.5, { w: 0.18 }), right = path(0.3, 0.3, 0.5, { w: 0.2 }), wanted = [{ key: "a", boxes: line }];
    expect(Object.keys(gather(wanted, { right, left }, FRAME))).toEqual([["left", "right"].join(TOGETHER)]);
    expect(gather(wanted, { right, left, whole: line }, FRAME)).toEqual({});
  });
});

describe.skipIf(!canRender)("reading a move from the picture alone", { timeout: 60_000 }, () => {
  const w = workDir(); afterAll(() => w.clean());
  /** A mark of its own shade that fades in. `ink` is how dark it gets, `dim` how much darker its left half and lighter its right half is all the time. */
  const clip = (name: string, o: { from?: number; to?: number; ink?: number; dim?: number } = {}) => { const { from = 600, to = 750, ink = 90, dim = 0 } = o; return rawClip(w.path(`${name}.mp4`), { secs: 1.6, fps: 30, crf: 4 }, (paint, ms) => { paint(0, 0, 480, 272, 200); for (const [x, by] of [[180, dim], [240, -dim]] as const) paint(x, 90, 60, 90, 200 - by - ink * ramp(ms, from, to)); }); };
  const ask = async (got: string) => { const ref = await openVideo(clip("ref")), other = await openVideo(got), roi: [number, number, number, number] = [180 / 480, 90 / 272, 300 / 480, 180 / 272], q = (startMs: number, endMs: number) => ({ roi, startMs, endMs }); return readGuided([q(500, 850), q(500, 660), q(690, 850)], ref, other, {}); }, sure = (v: Awaited<ReturnType<typeof ask>>) => v.every((x) => x.time === "right" || !!x.same);
  it("reads a mark of a little other shade, which is too far off to count as the same picture", async () => { const v = await ask(clip("dim", { dim: 10 })); expect(v[0]!.time).toBe("unknown"); expect(sure(v)).toBe(true); });
  it.each([["late", { from: 730, to: 880 }], ["early", { from: 470, to: 620 }], ["that takes longer", { to: 880 }], ["that goes half as far", { ink: 45 }], ["that does not fade", { from: -300, to: -200 }]])("never reads one %s as the same", async (name, o) => { for (const dim of [0, 10]) expect(sure(await ask(clip(`${name.replaceAll(" ", "-")}-${dim}`, { ...o, dim })))).toBe(false); });
});

describe.skipIf(!canRender)("scoring a spec with no manifest", { timeout: 120_000 }, () => {
  const w = workDir(), reference = w.path("reference.mp4"); let measurement: Measurement;
  beforeAll(async () => {
    await exportMp4(specPage(ad()), { width: 640, height: 360, fps: 30, out: reference }); measurement = await measureVideo(reference);
    const shown = await withMotionPage(specPage(ad()), { width: 640, height: 360 }, {}, (m) => m.rects()); const words = [0, 1, 2].map((i) => shown[`line.${i}`]!.own); wordsAt = words.map((o) => o[0]);
    // In any font there is a space between them.
    for (const i of [1, 2]) expect(words[i]![0] - (words[i - 1]![0] + words[i - 1]![2])).toBeGreaterThan(4);
  }, 120_000);
  afterAll(() => w.clean());
  const score = (t: Twist = {}): Promise<SpecScore> => scoreSpec({ reference, measurement, spec: ad(t) }), said = (r: SpecScore) => r.summary.corrections.join("\n"), named = (r: SpecScore) => new Set(r.pairs.map((p) => p.part));

  it("passes the same spec, with every part paired by its own name", async () => {
    const r = await score(); expect(r.summary).toMatchObject({ verdict: "pass", picture: { ok: true, faults: 0 }, openGaps: 0, corrections: [], more: 0 });
    expect(r.summary.motion.moves.matched).toBe(r.summary.motion.moves.of); expect(r.summary.motion.moves.of).toBeGreaterThanOrEqual(8);
    for (const id of ["banner", "badge", "tile-one", "tile-two", "card-a", "card-b", "card-c", "line"]) expect(named(r), id).toContain(id);
  });
  it("passes small differences: 6 px and 40 ms", async () => { expect((await score({ shift: { banner: [6, 0], "tile-one": [-6, 4] }, late: { badge: 40, line: 40 } })).summary).toMatchObject({ verdict: "pass", corrections: [] }); });
  it("finds a part that looks right but stands 10% off", async () => {
    const r = await score({ shift: { banner: [64, 0] } }); expect(r.summary.verdict).toBe("miss"); expect(r.summary.corrections).toHaveLength(1); expect(said(r)).toMatch(/^banner\b.*10\.0%/); expect(named(r)).toContain("banner");
  });
  it("finds two like parts that were swapped", async () => {
    const r = await score({ x: { "tile-one": 560, "tile-two": 480 } }); expect(r.summary.verdict).toBe("miss"); expect(said(r)).toContain("tile-one"); expect(said(r)).toContain("tile-two"); expect(said(r)).not.toMatch(/banner|badge|card|line/);
  });
  it("names the place and time of a part that is missing", async () => {
    const r = await score({ without: ["badge"] }); expect(r.summary.verdict).toBe("miss"); expect(r.pairs.filter((p) => p.part === null)).toHaveLength(1); expect(r.summary.corrections).toHaveLength(1); expect(said(r)).toMatch(/Missing.*\d+ to \d+ ms.*x \d+ to \d+%/); expect(said(r)).not.toContain("the picture is right there");
  });
  it("finds a missing line of text as missing, not as unfollowed", async () => { const r = await score({ without: ["line"] }); expect(r.summary.verdict).toBe("miss"); expect(said(r)).toMatch(/Missing/); expect(said(r)).not.toContain("the picture is right there"); });
  it("finds what is late, and says by how much", async () => {
    const r = await score({ late: { badge: 150, line: 150 } }); expect(r.summary.verdict).toBe("miss"); const badge = /badge.*?(\d+) ms late/.exec(said(r)); expect(Math.abs(Number(badge?.[1]) - 150)).toBeLessThan(34); expect(said(r)).toMatch(/line\b.*late/); expect(said(r)).not.toMatch(/banner|tile/);
  });
  describe("with interaction states after the entrance", () => {
    /** The ad at rest from 2000 ms of its 2400, then a hover that lifts the badge and a press that shrinks the banner and turns the ground of a tile. */
    const lively = (t: Twist = {}, rest = 2000, long = rest + 700): MotionStudioSpec => {
      const s = ad(t), state = (id: string, part: string, prop: Track["prop"], keys: Track["keys"]): Track => ({ id, target: { part }, prop, keys, source: { status: "estimated" } });
      return { ...s, durationMs: long, markers: [{ id: "start", t: 0, label: "Start" }, { id: "rest", t: rest, label: "At rest" }, { id: "up", t: rest + 300, label: "Up" }, { id: "calm", t: rest + 400, label: "At rest again" }, { id: "down", t: rest + 700, label: "Down" }],
        interactions: [{ id: "in", trigger: "load", from: "start", to: "rest" }, { id: "lift", trigger: "hover", part: "badge", from: "rest", to: "up" }, { id: "push", trigger: "press", part: "banner", from: "calm", to: "down" }],
        tracks: [...s.tracks, state("badge-lift", "badge", "scale", [{ t: rest, v: 1 }, { t: rest + 300, v: 1.5, ease: "ease-out" }, { t: rest + 400, v: 1, ease: "hold" }]), state("banner-push", "banner", "scale", [{ t: rest + 400, v: 1 }, { t: rest + 700, v: 0.6, ease: "ease-out" }]), state("tile-turn", "tile-one", "background", [{ t: rest + 400, v: FILLS["tile-one"]! }, { t: rest + 700, v: "#ff0000", ease: "linear" }])] };
    };
    const of = (spec: MotionStudioSpec) => scoreSpec({ reference, measurement, spec }), length = /^The spec runs /m;
    it.each([["before the video ends", 2000], ["with the video's end", 2400]])("passes a match whose states start %s, and says that they were not measured", async (_, rest) => {
      const r = await of(lively({}, rest)); expect(r.summary).toMatchObject({ verdict: "pass", picture: { ok: true, faults: 0 }, corrections: [] }); expect(r.score.gates.duration.ok).toBe(true); expect(r.summary.motion.moves.of).toBeGreaterThanOrEqual(8);
      const said = r.summary.unchecked!.join("\n"); expect(said).toContain(`The interaction states were not measured: lift (hover, ${rest} to ${rest + 300} ms), push (press, ${rest + 400} to ${rest + 700} ms).`); expect(said).not.toContain("Not timed");
    });
    it("fails the length when a loop has ended before the video, and takes a view that begins the piece for its entrance", async () => {
      const looped = lively(); looped.markers.push({ id: "round", t: 1500, label: "Round" }); looped.interactions.unshift({ id: "again", trigger: "loop", from: "start", to: "round" }); looped.interactions = looped.interactions.filter((i) => i.id !== "in");
      const r = await of(looped); expect(r.summary.verdict).toBe("miss"); expect(r.score.gates.duration.ok).toBe(false); expect(said(r)).toMatch(length);
      const viewed = lively(); viewed.markers[0]!.t = 100; viewed.interactions[0]!.trigger = "inview"; const v = await of(viewed); expect(v.summary).toMatchObject({ verdict: "pass", corrections: [] }); expect(v.score.gates.duration.ok).toBe(true); expect(v.summary.unchecked!.join("\n")).not.toContain("in (inview");
    });
    it("still misses a wrong entrance, and says nothing of the length", async () => {
      const r = await of(lively({ late: { badge: 150 } })); expect(r.summary.verdict).toBe("miss"); expect(said(r)).toMatch(/badge.*late/); expect(said(r)).not.toMatch(/banner|tile/); expect(said(r)).not.toMatch(length); expect(r.score.gates.duration.ok).toBe(true);
      const off = await of(lively({ shift: { banner: [64, 0] } })); expect(off.summary.verdict).toBe("miss"); expect(said(off)).toMatch(/^banner\b/);
    });
    it("fails the length of an entrance that is too long, with states or without, and of a timeline that runs on after them", async () => {
      for (const spec of [lively({}, 2900), lively({}, 2000, 3400), { ...ad(), durationMs: 3000 }]) { const r = await of(spec); expect(r.summary.verdict).toBe("miss"); expect(r.score.gates.duration).toMatchObject({ ok: false, renderMs: spec.durationMs }); expect(said(r)).toMatch(length); expect(r.summary.unchecked!.join("\n")).not.toContain("interaction states"); }
    });
  });
  it("gives a late row of cards one correction", async () => { const r = await score({ late: { "card-a": 150, "card-b": 150, "card-c": 150 } }); expect(r.summary.verdict).toBe("miss"); expect(r.summary.corrections.filter((c) => c.includes("card-"))).toHaveLength(1); for (const c of ["card-a", "card-b", "card-c"]) expect(said(r)).toContain(c); expect(said(r)).toMatch(/late/); });
  it("tells a wrong look from a wrong move, also a colour that is as light", async () => {
    const r = await score({ fills: { "tile-one": "#b45309", "tile-two": "#0f766e" } }); expect(r.summary.verdict).toBe("miss"); expect(r.summary.motion.moves.matched).toBe(r.summary.motion.moves.of); expect(r.summary.motion.parts.matched).toBe(r.summary.motion.parts.of);
    expect(r.summary.picture.ok).toBe(false); expect(said(r)).toMatch(/^tile-one: (looks different from|has another colour than) the reference/m); expect(said(r)).toMatch(/^tile-two: (looks|has)/m); expect(said(r)).not.toMatch(/too (low|high)|missing/);
  });
  it("says when two parts fit as well", async () => { const r = await score({ twin: "banner" }); expect(r.pairs.find((p) => p.also.length)).toMatchObject({ also: [expect.stringMatching(/^banner/)] }); });
  it("takes a line made of separate words, and misses the word that is late or not there", async () => {
    const same = await score({ words: 300 }); expect(same.summary.verdict).toBe("pass"); expect(same.score.rows.filter((r) => r.status === "miss")).toEqual([]);
    const less = await score({ words: 300, without: ["word-two"] }); expect(less.summary.verdict).toBe("miss"); expect(less.summary.picture.faults).toBeGreaterThan(0); expect(less.summary.corrections[0]).toMatch(/[Mm]issing/);
    const slow = await score({ words: 450 }); expect(slow.summary.verdict).toBe("miss"); expect(slow.summary.corrections[0]).toMatch(/^word-three: .*200 ms late/); expect(said(slow)).toContain("word-two");
  });
  describe("with parts the measuring cuts in its own way", () => {
    const clip = w.path("deck.mp4"), again = w.path("deck-again.mp4"); let seen: Measurement; const run = (o: Wrong) => scoreSpec({ reference: again, measurement: seen, spec: deck(o) });
    // The reference is another encode of the same video, as any clip that is dropped in is.
    beforeAll(async () => { await exportMp4(specPage(deck()), { width: 640, height: 360, fps: 30, out: clip }); ffmpeg("-i", clip, "-c:v", "libx264", "-crf", "29", "-pix_fmt", "yuv420p", again); seen = await measureVideo(again); }, 120_000);
    it("never misses a copy, and reads a stretched line as one part of the spec", async () => { const r = await run({}); expect(r.score.rows.filter((x) => x.status === "miss")).toEqual([]); expect(r.score.areas).toEqual([]); expect(r.summary.verdict).not.toBe("miss"); expect(r.pairs.filter((p) => p.part === "price").length).toBeGreaterThan(1); });
    it("gives a late stretched line one correction, not one for each letter", async () => { const r = await run({ late: "price" }); expect(r.summary.verdict).toBe("miss"); expect(r.summary.corrections[0]).toMatch(/^price\b.*late/); expect(r.summary.corrections.filter((c) => c.startsWith("price"))).toHaveLength(1); });
    it("names the leaf that is wrong among those that join into one shape", async () => { expect((await run({ hide: "leaf-3" })).summary.corrections[0]).toMatch(/^leaf-3\b/); const aside = await run({ aside: "leaf-3" }); expect(aside.summary.corrections[0]).toMatch(/^leaf-3\b/); expect(aside.summary.corrections.join()).not.toContain("away then"); });
    it("counts what is missing in the picture and says it first", async () => { for (const o of [{ without: "leaf-2" }, { hide: "price" }]) { const r = await run(o); expect(r.summary.verdict).toBe("miss"); expect(r.summary.picture.ok).toBe(false); expect(r.summary.picture.faults).toBeGreaterThan(0); expect(r.summary.corrections[0]).toMatch(/issing/); } });
    it("counts what the reference does not have, and names it", async () => {
      for (const without of ["leaf-1", "leaf-2"]) {
        const less = w.path(`deck-no-${without}.mp4`); await exportMp4(specPage(deck({ without })), { width: 640, height: 360, fps: 30, out: less }); const r = await scoreSpec({ reference: less, measurement: await measureVideo(less), spec: deck() });
        expect(r.summary.verdict).toBe("miss"); expect(r.summary.picture.faults).toBeGreaterThan(0); expect(r.summary.corrections[0]).toMatch(new RegExp(`^${without}\\b.*the reference has nothing there`));
      }
    });
    it("misses a pale panel that is late or aside, though the picture hardly shows it", async () => { for (const o of [{ late: "pale" }, { aside: "pale" }]) { const r = await run(o); expect(r.summary.verdict).toBe("miss"); expect(r.summary.corrections[0]).toMatch(/^pale\b/); } });
  });
  it("does not take a soft shadow for a wrong size", async () => {
    const own = w.path("shadows.mp4"); await exportMp4(specPage(ad({ shadows: true })), { width: 640, height: 360, fps: 30, out: own }); const m = await measureVideo(own), run = (t: Twist) => scoreSpec({ reference: own, measurement: m, spec: ad({ ...t, shadows: true }) });
    const same = await run({}); expect(said(same)).not.toMatch(/banner|badge|tile|Missing|No part/); expect(same.summary.verdict).not.toBe("miss"); expect((await run({ late: { badge: 150 } })).summary.corrections[0]).toMatch(/^badge.*late/);
  });
  it("finds a cut where it is, also when the frame beside it changes more", async () => {
    const clip = w.path("cut.mp4"); rawClip(clip, { secs: 1.2, fps: 20 }, (paint, ms) => { paint(0, 0, 480, 272, ms < 550 ? 20 : ms < 600 ? 170 : 110); if (ms < 600) paint(20 + 300 * ramp(ms, 500, 550), 100, 60, 60, 240); });
    const boxes = Array.from({ length: 12 }, (_, i) => ({ t: i * 50, x: (20 + 300 * ramp(i * 50, 500, 550)) / 480, y: 100 / 272, w: 60 / 480, h: 60 / 272 })), shots = [{ id: "s1", startMs: 0, endMs: 600 }, { id: "s2", startMs: 600, endMs: 1200 }];
    const r = await scoreRun({ reference: clip, render: clip, manifest: { shots, parts: [{ name: "box", shot: "s1", roi: [0, 0.3, 1, 0.7], method: "box", moves: [{ what: "moves right", startMs: 500, endMs: 550 }] }] }, boxes: { reference: { "s1/box": boxes } } }, { "s1/box": boxes }, { until: Date.now() + 60_000 });
    expect(r.rows.map((x) => [x.what, x.status])).toEqual([["", "pass"], ["moves right", "pass"]]); expect(r.areas).toEqual([]);
  });
  it("never passes a shot the measuring could not read", async () => {
    const open = structuredClone(measurement); open.shots[0]!.unmeasured.push({ what: "moving part", reason: "too fast to follow", startMs: 500, endMs: 900 });
    const r = await scoreSpec({ reference, measurement: open, spec: ad() }); expect(r.summary).toMatchObject({ verdict: "not_fully_measured", openGaps: 1, corrections: [], unread: [{ kind: "reference", part: null, move: null, startMs: 500, endMs: 900, why: "moving part: too fast to follow" }], unreadMore: 0 }); expect(r.score.pass).toBe(false);
  });
  it("lists what it could not read beside the faults, at most 8 of them and the rest as a number", async () => {
    const open = structuredClone(measurement); for (let i = 0; i < 11; i++) open.shots[0]!.unmeasured.push({ what: `moving part ${i + 1}`, reason: "too fast to follow", startMs: 100 * i, endMs: 100 * i + 50 });
    const { summary, score } = await scoreSpec({ reference, measurement: open, spec: ad({ late: { badge: 150 } }) }); expect(summary.verdict).toBe("miss"); expect(summary.corrections.length).toBeGreaterThan(0); expect(summary.corrections.join()).not.toMatch(/too fast|could not be read/);
    expect(summary.unread).toHaveLength(8); expect(summary.unread.length + summary.unreadMore).toBe(score.rows.filter((r) => r.status === "unmeasured").length + 11);
  });
  it("writes no render over the reference", async () => { await expect(scoreSpec({ reference, measurement, spec: ad(), out: reference })).rejects.toThrow(/over the reference/); });
  it("says so when a part only plays the reference's own video", async () => {
    const film = w.path("reference.webm"); ffmpeg("-i", reference, "-c:v", "libvpx-vp9", "-crf", "20", "-b:v", "0", film);
    const spec: MotionStudioSpec = { ...ad(), html: '<video data-part="film" data-slot="film"></video>', styles: { film: { position: "absolute", left: 0, top: 0, width: 640, height: 360 } }, fit: {}, splits: {}, tracks: [], slots: [{ id: "film", kind: "video", media: { root: "store", path: "film.webm" }, alt: "The ad", provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } } }] };
    const { summary, score } = await scoreSpec({ reference, measurement, spec, files: { "slot:film": { bytes: readFileSync(film), mime: "video/webm" } } }); expect(score.pass).toBe(false); expect(summary.verdict).toBe("not_fully_measured"); expect(summary.corrections).toEqual([]); expect(score.shots.some((s) => s.pass)).toBe(false);
    expect(summary.unread[0]).toMatchObject({ kind: "footage", part: "film", move: null, startMs: 0, why: expect.stringContaining("the reference's own video") });
  });
  it("lists the parts that move most and says what it left out", () => {
    const busy = structuredClone(measurement), s = busy.shots[0]!, banner = s.parts.reduce((a, b) => (Math.abs(b.boxes.at(-1)!.x - b.boxes[0]!.x) > Math.abs(a.boxes.at(-1)!.x - a.boxes[0]!.x) ? b : a));
    for (let i = 0; i < 77; i++) { const k = 1 - i / 100, x = banner.boxes[0]!.x; s.parts.push({ ...structuredClone(banner), id: `s1.many${i}`, boxes: banner.boxes.map((b) => ({ ...b, x: x + (b.x - x) * k, h: b.h * k })) }); }
    const plan = scorePlan(busy), listed = plan.manifest.parts.filter((p) => p.method === "box").map((p) => p.name), left = plan.leftOut.find((l) => l.reason.includes("kept short"))!;
    expect(listed).toHaveLength(PLAN_LIMITS.partsPerShot); expect(listed).toContain(banner.id); expect(listed).toContain("s1.many0"); expect(listed).not.toContain("s1.many76"); expect(left.parts).toContain("s1.many76"); expect(new Set([...listed, ...plan.leftOut.flatMap((l) => l.parts)]).size).toBeGreaterThanOrEqual(s.parts.length);
  });
  it("stops when told to, and when its time is up", async () => {
    const stop = new AbortController(), run = scoreSpec({ reference, measurement, spec: ad() }, { signal: stop.signal }); setTimeout(() => stop.abort(), 1500); const at = performance.now(); await expect(run).rejects.toMatchObject({ reason: "cancelled" }); expect(performance.now() - at).toBeLessThan(10_000);
    await expect(scoreSpec({ reference, measurement, spec: ad() }, { limits: { timeoutMs: 1200 } })).rejects.toMatchObject({ reason: "timeout" });
  });
  it("sees light parts on a dark one, and light words on a dark page", async () => {
    const spec = ad(); spec.background = "#0b0f19"; spec.styles.line!.color = "#ffffff"; spec.styles.row!.background = "#1e293b"; spec.styles["card-a"]!.background = "#0c101a"; spec.styles["card-b"]!.background = "#f8fafc";
    const got = await capturePartBoxes(specPage(spec), { width: 640, height: 360, parts: ["line", "row", "card-a", "card-b"], times: [300, 600, 900, 1100] }); expect(got.unseen).toEqual([]); expect(got.boxes["card-a"]).toHaveLength(4); expect(got.boxes.line).toHaveLength(4);
  });
  it("tells whether new words and colours keep the motion", async () => {
    const same = await specMotionKept({ before: ad(), after: ad({ copy: "Warm rolls today", fills: { banner: "#eb1f6f" } }) }); expect(same.instructions).toEqual([]); expect(same.kept).toBe(true);
    const late = await specMotionKept({ before: ad(), after: ad({ late: { badge: 150 } }) }); expect(late.kept).toBe(false); expect(late.instructions.join()).toContain("badge");
    const gone = await specMotionKept({ before: ad(), after: ad({ without: ["badge"] }) }); expect(gone.kept).toBe(false); expect(gone.instructions[0]).toMatch(/^badge: no longer moves/);
    const wiped = ad(); wiped.tracks.push({ id: "banner-wipe", target: { part: "banner" }, prop: "clipRight", keys: [{ t: 0, v: 100 }, { t: 600, v: 0 }], source: { status: "estimated" } });
    const dropWipe = await specMotionKept({ before: wiped, after: ad() });
    expect(dropWipe.kept).toBe(false);
    expect(dropWipe.instructions.join("\n")).toContain("banner");
  });
});
