import { execFileSync } from "node:child_process";
import type { MotionStudioSpec } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { applyMotionEdit } from "../../src/motion-studio/doc";
import { readMotionMarkup } from "../../src/motion-studio/markup";
import { specMotionKept } from "../../src/motion-studio/score";
import { partnersOf } from "../../src/motion-studio/score/partners";
import { toggles } from "../fixtures/motion-studio";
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
  it("looks at what a clock owns, which the page shows at rest", async () => {
    const after = toggles(); after.tracks.find((t) => t.id === "one-on")!.keys[1]!.v = -5;
    expect((await specMotionKept({ before: toggles(), after: toggles() })).instructions).toEqual([]);
    const r = await specMotionKept({ before: toggles(), after });
    expect([r.kept, r.parts.find((p) => p.part === "one")?.status]).toEqual([false, "changed"]); expect(r.instructions.join()).toMatch(/^one: moves across in another way/);
  });
  it("goes by the values of what shows only in a state of its own", async () => {
    const tip = (to: number) => { const s = toggles(); s.styles.one!.opacity = 0; s.tracks.push({ id: "one-shows", target: { part: "one" }, prop: "opacity", keys: [{ t: 500, v: 0 }, { t: 1100, v: to, ease: "linear" }], source: { status: "estimated" } }); return s; };
    const same = await specMotionKept({ before: tip(1), after: tip(1) }); expect(same.instructions).toEqual([]); expect(same.kept).toBe(true); expect(same.notes.join()).toContain("one: shows in no render"); expect(same.parts.find((p) => p.part === "one")?.status).toBe("never_shown");
    const other = await specMotionKept({ before: tip(1), after: tip(0.4) }); expect(other.kept).toBe(false); expect(other.instructions.join()).toMatch(/^one: /);
  });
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
  const told = async (before: MotionStudioSpec, after: MotionStudioSpec) => { const r = await specMotionKept({ before, after }); return { kept: r.kept, said: r.instructions.join("\n") }; }, line = (s: MotionStudioSpec, words: string) => { const slot = s.slots.find((x) => x.id === "line-text")!; if (slot.kind === "text") slot.value = words; };
  it("tells of a letter that has none to compare it with and moves by itself", async () => {
    const more = again(["EMBER", "PLUTO", "Faster"]), turn = move("odd", { part: "line.5" }, "rotate", [[300, 0], [900, 180]]); expect((await told(poster(), more)).kept).toBe(true);
    const r = await told(poster(), change(more, (n) => { n.tracks.push(turn); })); expect(r.kept).toBe(false); expect(r.said).toMatch(/^line, letter 6 of 6: it moves by itself/);
    expect((await told(change(more, (n) => { n.tracks.push(turn); }), again(["EMBER", "PLUTO", "Fast"]))).said).toMatch(/letter 6 of 6: in the old version it moves by itself/);
  });
  it("holds each letter against one of its own when they start from the centre", async () => {
    const centre = (s: MotionStudioSpec) => change(s, (n) => { for (const id of ["line-y", "line-show"]) track(n, id).stagger!.from = "center"; }), before = change(centre(poster()), (n) => { n.tracks.push(move("odd", { part: "line.2" }, "rotate", [[300, 0], [900, 180]])); });
    expect((await told(centre(poster()), centre(again(["EMBER", "PLUTO", "Faster"])))).kept).toBe(true); const r = await told(before, centre(again(["EMBER", "PLUTO", "Faster"]))); expect(r.kept).toBe(false); expect(r.said).toMatch(/^line, letter 4 of 6: /);
  });
  it.each([["words", "text", ["one", "two", "three"]], ["place in the stack", "order", [0, 5, 2]]] as const)("tells of a change of its %s in between that was not there", async (what, prop, v) => {
    const own = (keys: [number, number | string][]) => change(poster(), (n) => { if (prop === "text") { n.html = n.html.replace('<div data-part="mark"></div>', '<p data-part="mark">one</p>'); n.fit.mark = { mode: "shrink" }; } n.tracks.push(move("odd", { part: "mark" }, prop, keys)); });
    const r = await told(own([[0, v[0]], [200, v[1]], [800, v[2]]]), own([[0, v[0]], [200, v[1]], [500, v[0]], [800, v[2]]])); expect(r.kept).toBe(false); expect(r.said).toMatch(`mark: changes its ${what} 3 times, before it was 2`);
  });
  it("tells of a part that is taken out of the one that carries it", async () => {
    const carried = (inside: boolean) => change(poster(), (n) => { const tag = '<div data-part="tag"></div>'; n.html = n.html.replace('<div data-part="mark"></div>', `<div data-part="wrap">${inside ? tag : ""}</div><div data-part="mark"></div>${inside ? "" : tag}`); n.styles.wrap = { position: "absolute", left: 300, top: 120, width: 200, height: 50 }; n.styles.tag = { position: "absolute", left: 10, top: 10, width: 30, height: 30, background: "#111827" }; n.tracks.push(move("wrap-x", { part: "wrap" }, "x", [[300, -200], [900, 0]])); });
    expect((await told(carried(true), carried(true))).kept).toBe(true); const r = await told(carried(true), carried(false)); expect(r.kept).toBe(false); expect(r.said).toBe("tag: is no longer moved along by another part, before it was by wrap.");
  });
  it("asks of a part it lay in only what that part brought", async () => {
    const wrapped = (inside: boolean, prop: Track["prop"], v: [string | number, string | number]) => change(poster(), (n) => { const tag = '<div data-part="tag"></div>'; n.html = n.html.replace('<div data-part="mark"></div>', `<div data-part="wrap">${inside ? tag : ""}</div><div data-part="mark"></div>${inside ? "" : tag}`); n.styles.wrap = { position: "absolute", left: 0, top: 120, width: 200, height: 50 }; n.styles.tag = { position: "absolute", left: 10, top: 130, width: 30, height: 30, background: "#111827" }; n.tracks.push(move("wrap-it", { part: "wrap" }, prop, [[300, v[0]], [900, v[1]]])); });
    expect((await told(wrapped(true, "background", ["#ffffff", "#0f766e"]), wrapped(false, "background", ["#ffffff", "#0f766e"]))).said).toBe(""); expect((await told(wrapped(true, "opacity", [0, 1]), wrapped(false, "opacity", [0, 1]))).said).toMatch(/^tag: is no longer moved along/);
  });
  it("tells of a letter without a partner that is left out of what moves the others", async () => {
    const more = again(["EMBER", "PLUTO", "Faster"]), r = await told(poster(), change(more, (n) => { for (const id of ["line-y", "line-show"]) { const t = track(n, id).target; if ("group" in t) t.except = ["line.5"]; } })); expect(r.kept).toBe(false); expect(r.said).toMatch(/^line, letter 6 of 6: it is left out of what moves the others/);
  });
  it("goes by the words that show and not by the keys", async () => {
    const own = (keys: [number, string][]) => change(poster(), (n) => { n.html = n.html.replace('<div data-part="mark"></div>', '<p data-part="mark">one</p>'); n.fit.mark = { mode: "shrink" }; n.tracks.push(move("odd", { part: "mark" }, "text", keys)); }), was = own([[0, "one"], [200, "two"], [800, "three"]]);
    const r = await told(was, own([[0, "one"], [200, "one"], [800, "three"]])); expect(r.kept).toBe(false); expect(r.said).toMatch("mark: changes its words 1 times, before it was 2"); expect((await told(was, own([[0, "one"], [200, "two"], [500, "two"], [800, "three"]]))).said).toBe("");
  });
  it("leaves no browser open when the page of one version cannot be made", async () => {
    const lacks = change(poster(), (n) => { n.html = n.html.replace('<div data-part="ground"></div>', '<div data-part="ground"></div><img data-part="still" data-slot="still">'); n.styles.still = { position: "absolute", left: 540, top: 20, width: 80, height: 60 }; n.slots.push({ id: "still", kind: "image", media: { root: "store", path: "still.png" }, alt: "A dot", provenance: { from: "user" } }); });
    await expect(specMotionKept({ before: poster(), after: lacks })).rejects.toThrow(/was not given/); await new Promise((done) => setTimeout(done, 400)); let left = ""; try { left = execFileSync("pgrep", ["-lP", String(process.pid)]).toString(); } catch { /* none */ } expect(left).not.toMatch(/chrom/i);
  });
  it("takes no motion for kept that a picture out of the old video hides", async () => {
    const film = (covers: boolean) => change(poster(), (n) => { n.html = n.html.replace('<div data-part="ground"></div>', '<div data-part="ground"></div><img data-part="still" data-slot="still">'); n.styles.still = { position: "absolute", left: 540, top: 160, width: 80, height: 60 }; n.slots.push({ id: "still", kind: "image", media: { root: "store", path: "still.png" }, alt: "The dot", provenance: { from: "reference", frameMs: 0, region: { x: 0.8, y: 0.4, width: 0.1, height: 0.1 } }, ...(covers ? { alreadyShows: ["dot"] } : {}) }); });
    const png = { bytes: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), mime: "image/png" }, files = { before: { "slot:still": png }, after: { "slot:still": png } };
    expect((await specMotionKept({ before: film(false), after: film(false), files })).kept).toBe(true); const r = await specMotionKept({ before: film(false), after: film(true), files }); expect(r.kept).toBe(false); expect(r.instructions.join("\n")).toMatch(/^dot: is hidden in the new version/);
    const riding = (covers: boolean) => change(film(covers), (n) => { n.html = n.html.replace('<div data-part="dot"></div>', '<div data-part="ride"><div data-part="dot"></div></div>'); n.styles.ride = { position: "absolute", left: 0, top: 0, width: 640, height: 360 }; track(n, "dot-x").target = { part: "ride" }; }); expect((await specMotionKept({ before: riding(false), after: riding(true), files })).instructions.join("\n")).toMatch(/^dot: is hidden in the new version/);
    const both = await specMotionKept({ before: film(true), after: film(true), files }); expect(both.kept).toBe(true); expect(both.parts.map((p) => p.part)).not.toContain("dot"); expect(both.notes.join()).toMatch(/dot: a picture stands for it/);
  });
  it.each([-30, 0, 2, Number.NaN])("takes no %s frames a second", async (fps) => { await expect(specMotionKept({ before: poster(), after: poster(), fps })).rejects.toThrow(/too few/); });
});
