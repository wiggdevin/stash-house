import type { MotionStudioSpec } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { applyMotionEdit } from "../../src/motion-studio/doc";
import { readMotionMarkup } from "../../src/motion-studio/markup";
import { specMotionKept } from "../../src/motion-studio/score";
import { partnersOf } from "../../src/motion-studio/score/partners";
import { canRender } from "./fixture";

type Track = MotionStudioSpec["tracks"][number];
const move = (id: string, target: Track["target"], prop: Track["prop"], keys: [number, number | string][], more: Partial<Track> = {}): Track => ({ id, target, prop, keys: keys.map(([t, v], i) => ({ t, v, ...(i && typeof v === "number" ? { ease: "ease-out" as const } : {}) })), source: { status: "estimated" }, ...more });
/** A poster with every kind of thing that moves: two words that fill their boxes, a line that comes letter by letter, a row of cards one after the other, a small dot, a mark that turns, and a ground that flips its colour. */
function poster(): MotionStudioSpec {
  const card = (left: number) => ({ position: "absolute" as const, left, top: 250, width: 90, height: 60, background: "#0f766e" });
  return {
    version: 2, title: "Poster for Ember", width: 640, height: 360, durationMs: 2400, background: "#ffffff",
    html: '<div data-part="ground"></div><p data-part="ember" data-slot="ember-text"></p><p data-part="pluto" data-slot="pluto-text"></p><p data-part="line" data-slot="line-text"></p><div data-part="card-a" data-group="cards"></div><div data-part="card-b" data-group="cards"></div><div data-part="card-c" data-group="cards"></div><div data-part="dot"></div><div data-part="mark"></div>',
    styles: {
      ground: { position: "absolute", left: 0, top: 0, width: 640, height: 360 }, ember: { x: 20, y: 20, width: 280, height: 90, fontWeight: 900, color: "#111827" }, pluto: { x: 340, y: 20, width: 280, height: 90, fontWeight: 900, color: "#111827" },
      line: { position: "absolute", left: 20, top: 150, width: 400, height: 60, fontSize: 40, fontWeight: 700, color: "#111827" }, "card-a": card(20), "card-b": card(130), "card-c": card(240), dot: { position: "absolute", left: 560, top: 180, width: 20, height: 20, background: "#be185d" }, mark: { position: "absolute", left: 480, top: 260, width: 60, height: 60, background: "#1d4ed8" },
    },
    tracks: [
      move("ground-fill", { part: "ground" }, "background", [[0, "#ffffff"], [1200, "#fde68a"]].map(([t, v]) => [t, v] as [number, string])), move("ember-width", { part: "ember" }, "width", [[200, 20], [600, 280]]), move("pluto-width", { part: "pluto" }, "width", [[700, 20], [1100, 280]]),
      move("line-y", { group: "line" }, "y", [[300, 40], [600, 0]], { stagger: { eachMs: 100 } }), move("line-show", { group: "line" }, "opacity", [[300, 0], [600, 1]], { stagger: { eachMs: 100 } }), move("cards-y", { group: "cards" }, "y", [[900, 90], [1300, 0]], { stagger: { eachMs: 200 } }),
      move("dot-x", { part: "dot" }, "x", [[1500, -14], [1900, 0]]), move("mark-turn", { part: "mark" }, "rotate", [[1000, 0], [1600, 90]]),
    ],
    fit: { ember: { mode: "stretch" }, pluto: { mode: "stretch" }, line: { mode: "shrink" } }, splits: { line: { by: "characters" } }, offsets: {}, brand: { name: "Bakery", colors: {}, fonts: {} },
    slots: [{ id: "ember-text", kind: "text", value: "EMBER" }, { id: "pluto-text", kind: "text", value: "PLUTO" }, { id: "line-text", kind: "text", value: "Fast" }], markers: [], interactions: [], report: { recreated: ["All of it"], reused: [], notRecreated: [], confidence: "high" },
  };
}
const again = (text: [string, string, string]): MotionStudioSpec => { const r = applyMotionEdit(poster(), { op: "rebrand", name: "Bakery", text: { "ember-text": text[0], "pluto-text": text[1], "line-text": text[2] } }); if (!r.ok) throw new Error(r.error); return r.spec; };
const change = (s: MotionStudioSpec, f: (n: MotionStudioSpec) => void) => { const n = structuredClone(s); f(n); return n; };
const track = (s: MotionStudioSpec, end: string) => s.tracks.find((t) => t.id.endsWith(end))!, side = (spec: MotionStudioSpec) => ({ spec, markup: readMotionMarkup(spec.html).markup });

describe("finding the parts of one version in another", () => {
  const plain = (html: string): MotionStudioSpec => ({ ...poster(), html, slots: [] });
  it("goes by the rename that a rebrand does", () => { const { of, lost, added, unsure } = partnersOf(side(poster()), side(again(["ICE", "THUNDERCLOUDS", "Slow"]))); expect(of.get("ember")).toEqual({ to: "word-1", by: "rebrand" }); expect(of.get("pluto")).toEqual({ to: "word-2", by: "rebrand" }); expect(of.get("dot")).toEqual({ to: "dot", by: "name" }); expect([lost, added, unsure]).toEqual([[], [], []]); });
  it("follows the rename when the brand gets another name too, which takes a number of its own", () => { const was = { ...poster(), title: "Pebble poster", brand: { name: "Pebble", colors: {}, fonts: {} } }, r = applyMotionEdit(was, { op: "rebrand", name: "Bakery", text: { "ember-text": "ICE", "pluto-text": "THUNDERCLOUDS", "line-text": "Slow" } }); if (!r.ok) throw new Error(r.error); const { of, unsure } = partnersOf(side(was), side(r.spec)); expect([of.get("ember"), of.get("pluto"), unsure]).toEqual([{ to: "word-2", by: "rebrand" }, { to: "word-3", by: "rebrand" }, []]); });
  it("goes by the place where no name helps, also inside a part that was renamed", () => { const { of } = partnersOf(side(plain('<div data-part="a"><p data-part="b">x</p></div><div data-part="c"></div>')), side(plain('<div data-part="k"><p data-part="l">x</p></div><div data-part="c"></div>'))); expect([...of].map(([a, { to, by }]) => [a, to, by])).toEqual([["c", "c", "name"], ["a", "k", "place"], ["b", "l", "place"]]); });
  it("takes the names it is given first", () => { const { of } = partnersOf(side(plain('<div data-part="a"></div><div data-part="b"></div>')), side(plain('<div data-part="k"></div><div data-part="l"></div>')), { a: "l" }); expect([of.get("a"), of.get("b")]).toEqual([{ to: "l", by: "given" }, undefined]); });
  it("does not guess when the number differs", () => { const r = partnersOf(side(plain('<div data-part="a"></div><div data-part="b"></div>')), side(plain('<div data-part="k"></div>'))); expect(r.of.size).toBe(0); expect(r.unsure).toEqual([{ before: ["a", "b"], after: ["k"] }]); });
});

describe.skipIf(!canRender)("motion kept by a spec with new content", { timeout: 60_000 }, () => {
  const check = (after: MotionStudioSpec) => specMotionKept({ before: poster(), after }), bakery = again(["ICE", "THUNDERCLOUDS", "Slow bread"]);
  it.each([["short", again(["OX", "ICE", "Go"])], ["long", bakery]] as const)("keeps one motion with %s words, other names and other colours", async (_, spec) => {
    const other = change(spec, (n) => { n.background = "#111827"; n.styles["word-1"]!.color = "#f9fafb"; n.styles.dot!.background = "#fde68a"; track(n, "ground-fill").keys = [{ t: 0, v: "#000000" }, { t: 1200, v: "#7c2d12" }]; });
    const r = await check(other); expect(r.instructions).toEqual([]); expect(r.kept).toBe(true); expect(r.paired).toContainEqual({ before: "ember", after: "word-1", by: "rebrand" }); expect(r.notes.join()).toMatch(/^line: has \d letters and had 4/);
  });
  it("keeps when everything comes a frame later", async () => { expect((await check(change(bakery, (n) => { for (const t of n.tracks) for (const k of t.keys) if (k.t) k.t += 33; }))).instructions).toEqual([]); });
  it.each([
    ["a word is 150 ms late", (n) => { for (const k of track(n, "word-1-width").keys) k.t += 150; }, /^word-1 \(was ember\): moves from \d+ ms, but now starts 1[45]\d ms late/],
    ["a word is 100 ms late, just over the limit", (n) => { for (const k of track(n, "word-1-width").keys) k.t += 100; }, /^word-1 \(was ember\): .* ms late/],
    ["a word goes half as far", (n) => { track(n, "word-2-width").keys[0]!.v = 150; }, /^word-2 \(was pluto\): /],
    ["a small thing goes half as far", (n) => { track(n, "dot-x").keys[0]!.v = -7; }, /^dot: moves (4[5-9]|5[0-5])% as far as before/],
    ["two words come in the other order", (n) => { const a = track(n, "word-1-width"), b = track(n, "word-2-width"); [a.keys, b.keys] = [b.keys, a.keys]; }, /^word-1 \(was ember\): .*late.*\nword-2 \(was pluto\): .*early/],
    ["the cards come from the last", (n) => { track(n, "cards-y").stagger!.from = "last"; }, /^card-a: .*late.*\ncard-c: .*early/],
    ["the letters follow each other more slowly", (n) => { track(n, "line-y").stagger!.eachMs = 200; }, /^line: its letters start 200 ms after each other, before it was 100 ms\.\nline, letter 2 of 9: .*late.*more of it are off/],
    ["a word does not move", (n) => { track(n, "word-1-width").keys[0]!.v = 280; }, /^word-1 \(was ember\): no longer moves/],
    ["the mark turns late", (n) => { for (const k of track(n, "mark-turn").keys) k.t += 150; }, /^mark: .*turns in another way/],
    ["the ground flips late", (n) => { track(n, "ground-fill").keys[1]!.t = 1350; }, /^ground: changes its background at 1200 ms, but now 150 ms late/],
  ] as [string, (n: MotionStudioSpec) => void, RegExp][])("tells when %s, and blames nothing else", async (_, f, line) => { const r = await check(change(bakery, f)); expect(r.kept).toBe(false); expect(r.instructions.join("\n")).toMatch(line); expect(r.instructions).toHaveLength(line.source.includes("\\n") ? 2 : 1); });
  it("still tells what comes 100 ms late when the clip ends before it is there", async () => {
    const cut = (s: MotionStudioSpec) => change(s, (n) => { n.durationMs = 1900; for (const t of n.tracks) for (const k of t.keys) k.t = Math.min(k.t, 1900); });
    const late = (ms: number) => specMotionKept({ before: cut(poster()), after: cut(change(bakery, (n) => { for (const k of track(n, "dot-x").keys) k.t += ms; })) });
    expect((await late(33)).instructions).toEqual([]); expect((await late(100)).instructions.join("\n")).toMatch(/^dot: moves from \d+ ms, but now starts \d+ ms late[^\n]*$/);
  });
  it("never says kept when it cannot tell which part is which", async () => { const r = await check(change(bakery, (n) => { n.html = n.html.replaceAll("card-a", "tile-a").replaceAll("card-b", "tile-b").replace('<div data-part="card-c" data-group="cards"></div>', ""); for (const [a, b] of [["card-a", "tile-a"], ["card-b", "tile-b"]] as const) { n.styles[b] = n.styles[a]!; delete n.styles[a]; } delete n.styles["card-c"]; })); expect(r.kept).toBe(false); expect(r.instructions[0]).toMatch(/^Cannot tell which parts of the new version card-a, card-b, card-c became: tile-a, tile-b have other names/); });
});
