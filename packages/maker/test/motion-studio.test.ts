import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, onTestFinished } from "vitest";
import { MOTION_STUDIO_LIMITS, MotionStudioEditSchema, MotionStudioSpecSchema, cubicBezier, type MotionStudioEdit, type MotionStudioSpec, type MotionStudioStyle, type MotionStudioTrack } from "@stash/schema";
import { applyMotionEdit, applyMotionUndo, brandOf, exportMotionHtml, exportMotionReact, memberCounts, motionAssets, originalsLeft, motionPage, readMotionMarkup, renderMotion, validateMotionSpec } from "../src/motion-studio";
import { motionCss } from "../src/motion-studio/compile";
import { motionFonts } from "../src/motion-studio/fonts";
import { easeAt, mixColor, motionAt, motionStyle, planMotion, splitText, springAt, staggerDelay, startMs, stretchMatrix, valueAt } from "../src/motion-studio/runtime";
import * as embedded from "../src/motion-studio/runtime.generated";
import { EMBED_FILE, buildEmbed } from "../scripts/embed-motion-runtime";
import { HALVES, ad, card, toggles } from "./fixtures/motion-studio";
import { treeOf } from "../src/motion-studio/score/names";
import { uncheckedOf } from "../src/motion-studio/score/unchecked";

const good = (spec: unknown): MotionStudioSpec => { const r = validateMotionSpec(spec); if (!r.ok) throw new Error(r.errors.map((e) => e.message).join("\n")); return r.spec; };
const errorsOf = (spec: unknown): string => { const r = validateMotionSpec(spec); return r.ok ? "" : r.errors.map((e) => e.message).join("\n"); };
const withHtml = (html: string) => ({ ...card(), html, styles: {}, fit: {}, tracks: [], slots: [], interactions: [] });
const apply = (spec: MotionStudioSpec, edit: MotionStudioEdit) => { const r = applyMotionEdit(spec, MotionStudioEditSchema.parse(edit)); if (!r.ok) throw new Error(r.error); return r; };
const refusal = (spec: MotionStudioSpec, edit: MotionStudioEdit): string => { const r = applyMotionEdit(spec, edit); return r.ok ? "" : r.error; };
const states = (spec: MotionStudioSpec, times: number[]) => { const { doc } = renderMotion(spec, {}), plan = planMotion(doc, memberCounts(spec, readMotionMarkup(spec.html).markup)); return times.map((t) => motionAt(doc, plan, t)); };
const track = (spec: MotionStudioSpec, id: string): MotionStudioTrack => spec.tracks.find((k) => k.id === id)!;
const patched = (patch: Extract<MotionStudioEdit, { op: "patch" }>["patch"], parts = ["row-b"]): MotionStudioEdit => ({ op: "patch", parts, patch });

describe("parts with states of their own", () => {
  it("leaves a spec without owns byte for byte as it was", () => {
    const hash = (spec: MotionStudioSpec) => createHash("sha256").update(JSON.stringify(renderMotion(good(spec), {}))).digest("hex");
    expect([hash(ad()), hash(card())]).toEqual(["d3fe89244396608678e1b2465227539904ab72d4831b709a8b40ca6b6893e112", "876149212bdfe47294d8e1cb20597063d0a3fd175fbe86fef5bb7b297dcf37c0"]);
  });

  it("gives each owns list a clock that rests where its earliest state starts, and shows it at rest at any time", () => {
    const spec = good(toggles()), { doc, css } = renderMotion(spec, {}), { markup } = readMotionMarkup(spec.html), plan = planMotion(doc, memberCounts(spec, markup));
    expect(doc.clocks).toEqual([{ rest: 500, owns: ["one"] }, { rest: 1100, owns: ["two"] }, { rest: 1700, owns: ["three"] }]);
    expect(doc.interactions.map((i) => i.clock)).toEqual([undefined, 0, 1, 2, 2]); expect(css).not.toContain("translate(100px");
    for (const ms of [0, 800, 2100, 3000]) expect([motionAt(doc, plan, ms).one!.x, motionAt(doc, plan, ms).three!.x]).toEqual([0, 0]);
    expect(motionAt(doc, plan, 400, [1100, 1400, 2100])).toMatchObject({ one: { x: 100 }, two: { x: 50 }, three: { x: 4 }, panel: { opacity: 1 } });
    const tree = treeOf(spec, markup); expect([tree.moves("panel"), tree.moves("one")]).toEqual([true, false]);
  });

  it("says with a score that owned states were not checked", () => {
    const notes = (spec: MotionStudioSpec) => { const { markup } = readMotionMarkup(spec.html); return uncheckedOf(spec, markup, treeOf(spec, markup), []).join("\n"); };
    expect(notes(good(toggles()))).toContain("Interactive states are not checked by measuring, and no frame of the timeline shows them: one, two, three.");
    expect(notes(good(card()))).not.toContain("Interactive states");
  });

  it("covers the letters of an owned split part", () => {
    const s = toggles(); s.html = s.html.replace('aria-label="One"></button>', 'aria-label="One"></button><p data-part="word">on</p>');
    s.splits = { word: { by: "characters" } }; s.fit = { word: { mode: "shrink" } }; s.styles.word = { width: 60, height: 20 };
    s.tracks.push({ id: "word-up", target: { group: "word" }, prop: "y", keys: [{ t: 500, v: 0 }, { t: 900, v: -8 }], source: { status: "estimated" } }); s.interactions[1]!.owns = ["one", "word"];
    const spec = good(s), { doc } = renderMotion(spec, {}), plan = planMotion(doc, memberCounts(spec, readMotionMarkup(spec.html).markup));
    expect(motionAt(doc, plan, 900)["word.1"]!.y).toBe(0); expect(motionAt(doc, plan, 0, [900])["word.1"]!.y).toBe(-8);
  });

  it("takes longer copy on an owned staggered split, and says which letters come late", () => {
    const s = toggles(); s.html = s.html.replace('aria-label="One"></button>', 'aria-label="One"></button><p data-part="word" data-slot="word"></p>');
    s.splits = { word: { by: "characters" } }; s.fit = { word: { mode: "shrink" } }; s.styles.word = { width: 60, height: 20 }; s.slots.push({ id: "word", kind: "text", value: "on" });
    s.tracks.push({ id: "word-up", target: { group: "word" }, prop: "y", keys: [{ t: 500, v: 0 }, { t: 900, v: -8 }], stagger: { eachMs: 60 }, source: { status: "estimated" } }); s.interactions[1]!.owns = ["one", "word"];
    const { spec } = apply(good(s), { op: "copy", target: { slot: "word" }, value: "a much longer word" }), r = validateMotionSpec(spec);
    expect(r.ok && r.warnings.map((w) => w.message)).toContain('word: the last members of track "word-up" finish at 1740 ms, after its states end at 1100 ms; shorten the copy or the stagger');
  });

  it("remarks on a part left out of owns that moves with the control, and on a click that shares its list with a hover", () => {
    const warnings = (s: MotionStudioSpec) => { const r = validateMotionSpec(s); expect(r.ok).toBe(true); return r.warnings.map((w) => w.message).join("\n"); };
    expect(warnings(toggles())).toBe("");
    const knob = toggles(); knob.html = knob.html.replace('aria-label="One"></button>', 'aria-label="One"><span data-part="knob"></span></button>'); knob.styles.knob = { width: 8, height: 8 };
    const slide = { id: "knob-on", target: { part: "knob" }, prop: "x" as const, keys: [{ t: 500, v: 0 }, { t: 700, v: 4 }, { t: 900, v: 8 }], source: { status: "estimated" as const } };
    knob.tracks.push(slide);
    expect(warnings(knob)).toBe('knob: it is inside "one" and moves during its states, but owns does not name it, so using the control never moves it; add it to owns');
    slide.keys = [{ t: 0, v: 0 }, { t: 400, v: 8 }]; expect(warnings(knob)).toBe("");
    const shared = toggles(); shared.interactions[3]!.trigger = "click";
    expect(warnings(shared)).toContain("a click keeps its state, and a press with the same owns list throws it away");
  });

  it("does not let the order of the interactions choose where the piece waits", () => {
    const s = toggles(); delete s.stillAt; s.interactions = [s.interactions[3]!, { id: "start", trigger: "click", part: "panel", from: "ready", to: "a" }];
    s.tracks = s.tracks.filter((t) => t.id === "three-states"); s.tracks[0]!.keys.length = 2; s.tracks.push({ id: "panel-go", target: { part: "panel" }, prop: "x", keys: [{ t: 400, v: 0 }, { t: 500, v: 5 }], source: { status: "estimated" } });
    const { doc } = renderMotion(good(s), {});
    expect([startMs(doc), doc.stillMs]).toEqual([400, 400]);
  });

  it("refuses owns that names nothing, moves nothing, moves at other times, or is owned twice", () => {
    const change = (fn: (s: MotionStudioSpec) => void) => { const s = toggles(); fn(s); return errorsOf(s); };
    expect(change((s) => { s.interactions[1]!.owns = ["gone"]; })).toContain('no element with data-part="gone"');
    expect(change((s) => { s.interactions[1]!.owns = ["one", "panel"]; })).toContain("apart from");
    expect(change((s) => { s.interactions[2]!.owns = ["one", "two"]; })).toContain("apart from");
    expect(change((s) => { s.tracks = s.tracks.filter((k) => k.id !== "one-on"); })).toContain("no track changes it");
    expect(change((s) => { s.tracks.push({ id: "one-in", target: { part: "one" }, prop: "opacity", keys: [{ t: 0, v: 0 }, { t: 300, v: 1 }], source: { status: "estimated" } }); })).toContain("changes only inside its states, 500 to 1100 ms");
    expect(change((s) => { delete s.interactions[1]!.part; })).toContain("owns is only for");
    expect(change((s) => { s.interactions[0]!.owns = ["panel"]; })).toContain("owns is only for");
    expect(change((s) => { s.html = s.html.replace('aria-label="One"></button>', 'aria-label="One"><video data-part="film" data-slot="film"></video></button>'); s.styles.film = { width: 10, height: 10 }; s.slots.push({ id: "film", kind: "video", media: null, alt: "Film", provenance: { from: "user" } }); })).toContain("holds footage");
  });

  it("refuses owns that names a part twice, or more parts than one control moves", () => {
    const owning = (owns: string[]) => { const s = toggles(); s.interactions[1]!.owns = owns; return errorsOf(s); }, many = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
    expect(owning(["one", "one"])).toContain('owns names "one" twice');
    expect(owning(many(65))).toContain("owns can name 64 parts at most"); expect(owning(many(64))).not.toContain("at most");
  });

  it("remarks on a part left out of owns that changes at the very end of its states, and not on one that starts there", () => {
    const warnings = (keys: MotionStudioTrack["keys"], prop: "text" | "x" = "x") => {
      const s = toggles(); s.html = s.html.replace('aria-label="One"></button>', 'aria-label="One"><span data-part="knob">Off</span></button>'); s.styles.knob = { width: 20, height: 8 }; s.fit = { knob: { mode: "shrink" } };
      s.tracks.push({ id: "knob-on", target: { part: "knob" }, prop, keys, source: { status: "estimated" } }); const r = validateMotionSpec(s); return r.ok ? r.warnings.map((w) => w.message).join("\n") : r.errors.map((e) => e.message).join("\n");
    };
    expect(warnings([{ t: 0, v: "Off" }, { t: 1100, v: "On" }], "text")).toContain("owns does not name it"); expect(warnings([{ t: 0, v: 0 }, { t: 1100, v: 4, ease: "hold" }])).toContain("owns does not name it");
    expect(warnings([{ t: 1100, v: 0 }, { t: 1300, v: 4 }])).not.toContain("owns does not name it"); expect(warnings([{ t: 0, v: 0 }, { t: 500, v: 4, ease: "hold" }])).not.toContain("owns does not name it");
  });

  it("lets the words of an owned split part be cleared, and typed again", () => {
    const s = toggles(); s.html = s.html.replace('aria-label="One"></button>', 'aria-label="One"></button><p data-part="word" data-slot="word"></p>');
    s.splits = { word: { by: "characters" } }; s.fit = { word: { mode: "shrink" } }; s.styles.word = { width: 60, height: 20 }; s.slots.push({ id: "word", kind: "text", value: "on" });
    s.tracks.push({ id: "word-up", target: { group: "word" }, prop: "y", keys: [{ t: 500, v: 0 }, { t: 900, v: -8 }], source: { status: "estimated" } }); s.interactions[1]!.owns = ["one", "word"];
    const empty = apply(good(s), { op: "copy", target: { slot: "word" }, value: "" }).spec; expect(apply(empty, { op: "copy", target: { slot: "word" }, value: "off" }).spec.slots[0]).toMatchObject({ value: "off" });
    s.tracks.pop(); expect(errorsOf(s)).toContain("no track changes it"); s.slots[0] = { id: "word", kind: "text", value: "" }; expect(errorsOf(s)).toContain("no track changes it");
  });

  it("checks where the track of an owned split without words changes", () => {
    const s = toggles(); s.html = s.html.replace('aria-label="One"></button>', 'aria-label="One"></button><p data-part="word" data-slot="word"></p>');
    s.splits = { word: { by: "characters" } }; s.fit = { word: { mode: "shrink" } }; s.styles.word = { width: 60, height: 20 }; s.interactions[1]!.owns = ["one", "word"];
    const keys = (from: number, to: number, v: number) => { s.tracks = [...s.tracks.filter((k) => k.id !== "word-up"), { id: "word-up", target: { group: "word" }, prop: "y", keys: [{ t: from, v: 0 }, { t: to, v }], stagger: { eachMs: 40, from: "first" }, source: { status: "estimated" } }]; };
    for (const value of ["on", ""]) {
      s.slots = [{ id: "word", kind: "text", value }];
      keys(100, 900, -8); expect(errorsOf(s), value).toContain('track "word-up" changes y from 100 to 900 ms'); keys(500, 900, 0); expect(errorsOf(s), value).toContain("no track changes it"); keys(500, 900, -8); good(s);
    }
  });

  it("asks nothing new of a split without words that no interaction owns", () => {
    const s = toggles(); s.html = s.html.replace('aria-label="One"></button>', 'aria-label="One"></button><p data-part="word" data-slot="word"></p>');
    s.splits = { word: { by: "characters" } }; s.fit = { word: { mode: "shrink" } }; s.styles.word = { width: 60, height: 20 }; s.slots.push({ id: "word", kind: "text", value: "" });
    s.tracks.push({ id: "word-up", target: { group: "word" }, prop: "y", keys: [{ t: 100, v: 0 }, { t: 900, v: 0 }], stagger: { eachMs: 40, from: "first" }, source: { status: "estimated" } });
    good(s); s.interactions[1]!.owns = ["one", "word"]; expect(errorsOf(s)).toContain("no track changes it");
    // Every spec stored before there was owns is one without it.
    for (const i of s.interactions) delete i.owns; good(s);
  });

  it("edits the colour and the words of an owned part as they show, at rest, whatever the time", () => {
    const s = toggles(); s.html = s.html.replace('aria-label="One"></button>', 'aria-label="One"></button><p data-part="word">Off</p>'); s.styles.word = { width: 60, height: 20 }; s.fit = { word: { mode: "shrink" } };
    s.tracks.push({ id: "paint", target: { part: "one" }, prop: "background", keys: [{ t: 500, v: "#2563eb" }, { t: 1100, v: "#111111", ease: "linear" }], source: { status: "estimated" } }, { id: "say", target: { part: "word" }, prop: "text", keys: [{ t: 0, v: "Off" }, { t: 800, v: "On" }], source: { status: "estimated" } });
    s.interactions[1]!.owns = ["one", "word"]; const spec = good(s), values = (r: MotionStudioSpec, id: string) => track(r, id).keys.map((k) => k.v);
    expect(states(spec, [1100])[0]).toMatchObject({ word: { text: "Off" } });
    expect(values(apply(spec, { op: "color", parts: ["one"], prop: "background", value: "#00aa00", atMs: 1100 }).spec, "paint")).toEqual(["#00aa00", "#111111"]);
    expect(values(apply(spec, { op: "copy", target: { part: "word" }, value: "No", atMs: 1100 }).spec, "say")).toEqual(["No", "On"]);
  });

  it("renames what is owned with a new brand, and a patch cannot take an owned part away", () => {
    const branded = toggles(); branded.brand = { name: "Orla", colors: {}, fonts: {} };
    const named = good(JSON.parse(JSON.stringify(branded).replaceAll('"one"', '"orla-one"').replaceAll('data-part=\\"one\\"', 'data-part=\\"orla-one\\"'))), renamed = apply(named, { op: "rebrand", name: "Marl" }).spec;
    expect(renamed.interactions[1]!.part).not.toContain("orla"); expect(renamed.interactions[1]!.owns).toEqual([renamed.interactions[1]!.part]);
    const spec = good(toggles());
    expect(refusal(spec, patched({ html: { panel: '<div data-part="panel"></div>' } }, ["panel"]))).toContain('data-part="one"');
  });
});

describe("the player's values", () => {
  it("gives the same picture whatever was shown before", () => {
    for (const spec of [good(ad()), good(card())]) {
      const times = Array.from({ length: 61 }, (_, i) => (i * spec.durationMs) / 60), forward = states(spec, times), order = times.map((_, i) => (i * 37) % times.length), mixed = states(spec, order.map((i) => times[i]!));
      order.forEach((at, i) => expect(mixed[i]).toEqual(forward[at]));
    }
  });
  it("moves a spring like a damped mass, and lands on the key", () => {
    for (const bounce of [0, 0.2, 0.5, 0.9]) {
      const zeta = 1 - bounce, damped = Math.sqrt(1 - zeta * zeta), omega = bounce === 0 ? 9.2334 : Math.min(-Math.log(0.001 * damped) / zeta, 9.2334 / zeta), h = 1e-5;
      let x = 0, v = 0, peak = 0;
      for (let i = 1; i < 1 / h; i++) { v += h * (omega * omega * (1 - x) - 2 * zeta * omega * v); x += h * v; peak = Math.max(peak, x); if (i % 5000 === 0) expect(springAt(bounce, i * h)).toBeCloseTo(x, 2); }
      expect(peak > 1.001).toBe(bounce > 0.1);
      expect(Math.abs(springAt(bounce, 0.99999) - 1)).toBeLessThan(0.0015);
      expect(springAt(bounce, 1)).toBe(1);
    }
  });
  it("eases into a key, holds, and keeps the last value", () => {
    const keys = [{ t: 100, v: 0 }, { t: 200, v: 10, ease: "linear" }, { t: 300, v: 20, ease: "hold" }];
    expect([0, 100, 150, 200, 299, 300, 900].map((t) => valueAt(keys, "x", t))).toEqual([0, 0, 5, 10, 10, 20, 20]);
    expect(easeAt([0.2, 0.8, 0.2, 1], 0.3)).toBeCloseTo(cubicBezier(0.2, 0.8, 0.2, 1, 0.3), 10);
  });
  it("mixes colours with premultiplied alpha", () => {
    expect(mixColor("#ff0000", "rgba(0,0,255,0)", 0.5)).toBe("rgba(255, 0, 0, 0.5)");
    expect(mixColor("#000", "#fff", 0.5)).toBe("rgba(128, 128, 128, 1)");
  });
  it("always writes transforms in one order", () => {
    expect(motionStyle({ scale: 2, skewX: 5, rotate: 10, rotateY: 20, rotateX: 30, z: 4, y: 2, x: 1, transformPerspective: 500, scaleX: 0.5 }).transform).toBe("perspective(500px) translate3d(1px, 2px, 4px) rotateX(30deg) rotateY(20deg) rotate(10deg) skewX(5deg) scale(1, 2)");
  });
  it("staggers from the first, the last or the middle", () => {
    const delays = (n: number, from?: string) => Array.from({ length: n }, (_, i) => staggerDelay(i, n, 10, from));
    expect(delays(4)).toEqual([0, 10, 20, 30]); expect(delays(4, "last")).toEqual([30, 20, 10, 0]); expect(delays(4, "center")).toEqual([10, 0, 0, 10]); expect(delays(3, "center")).toEqual([10, 0, 10]);
  });
  it("splits by what a reader sees as one letter", () => {
    expect(splitText("é👩‍👩‍👧 b\nc", "characters")).toEqual([[["é", "👩‍👩‍👧"], ["b"]], [["c"]]]);
    expect(splitText("one  two", "words")).toEqual([[["one"], ["two"]]]);
  });
  it("fills a box exactly, slanted or not", () => {
    const ink: [number, number, number][] = [[-0.7, 0.1, 0.4], [-0.3, 0.05, 0.5], [0, 0.1, 0.45]];
    for (const slant of [0, 15, -20]) {
      const [a, , c, d, e, f] = stretchMatrix(ink, 50, { x: 10, y: 20, width: 300, height: 90 }, slant).slice(7, -1).split(",").map(Number) as [number, number, number, number, number, number];
      const xs = ink.flatMap(([row, l, r]) => [l, r].map((x) => a * x * 50 + c * (row + 2) * 50 + e)), ys = ink.map(([row]) => d * (row + 2) * 50 + f);
      expect(Math.min(...xs)).toBeCloseTo(10, 2); expect(Math.max(...xs)).toBeCloseTo(310, 2); expect(Math.min(...ys)).toBeCloseTo(20, 2); expect(Math.max(...ys)).toBeCloseTo(110, 2);
      expect(Math.atan(-c / d) * 180 / Math.PI).toBeCloseTo(slant, 2);
    }
  });
  it("is embedded in its current form", () => {
    expect(readFileSync(EMBED_FILE, "utf8"), "run pnpm --filter @stash/maker embed:motion-runtime").toBe(buildEmbed());
    expect(embedded.RUNTIME_TS).toContain("function cubicBezier(");
  });
});

describe("validation", () => {
  it("accepts the fixtures without a warning and is stable", () => {
    for (const spec of [ad(), card()]) { const r = validateMotionSpec(spec); expect(r).toMatchObject({ ok: true, warnings: [] }); expect(JSON.stringify(good(good(spec)))).toBe(JSON.stringify(good(spec))); }
  });
  it.each([
    ["script", "<script>alert(1)</script>"], ["style", "<style>p{color:red}</style>"], ["svg", "<svg><path d='M0 0'/></svg>"], ["canvas", "<canvas></canvas>"], ["iframe", "<iframe src='https://example.com'></iframe>"],
    ["link", "<link rel=stylesheet href=x>"], ["object", "<object data=x></object>"], ["embed", "<embed src=x>"], ["a", "<a href='javascript:1'>x</a>"], ["template", "<template><b>x</b></template>"], ["math", "<math><mi>x</mi></math>"],
  ])("refuses <%s>, naming the part around it", (tag, html) => { expect(errorsOf(withHtml(`<div data-part="box">${html}</div>`))).toContain(`box: <${tag}> is not allowed; `); });
  it.each([["onclick", "use interactions"], ["style", "put its look in styles"], ["class", "data-part"], ["id", "data-part"], ["src", "use data-slot"], ["href", "use data-slot"], ["data-x", "is not allowed"], ["contenteditable", "is not allowed"]])("refuses the attribute %s", (name, help) => {
    const text = errorsOf(withHtml(`<div data-part="box" ${name}="x"></div>`)); expect(text).toContain(`box: `); expect(text).toContain(name); expect(text).toContain(help);
  });
  it.each(['<p data-part="a">x<div data-part="b">y</div></p>', '<div data-part="a"><video data-part="b" data-slot="v"><p data-part="c">x</p></div>', '<div data-part="a">'])("reports broken nesting instead of moving parts: %s", (html) => { expect(errorsOf(withHtml(html))).toMatch(/^(a|b): <(p|video|div)> is not closed, or holds something HTML does not allow/); });
  it("rebuilds the markup, so comments, indents and odd entities cannot get through", () => {
    const r = good({ ...card(), html: card().html.replace("<h2", "<!--x-->\n  <h2").replace("Today &amp; later", "\n  Today &AMP; \n later ") });
    expect(r.html).toBe(good(card()).html);
  });
  it.each(["clipPath", "maskImage", "animation", "transition", "backgroundImage", "content", "filter"])("refuses the style %s", (key) => {
    const text = errorsOf({ ...card(), styles: { ...card().styles, card: { [key]: "url(x)" } } }); expect(text).toContain("card (styles.card)"); expect(text).toContain(`"${key}" is not a field here; remove it`);
  });
  it("refuses urls in values, drawn shapes and SVG files", () => {
    const style = (s: object) => errorsOf({ ...card(), styles: { ...card().styles, "row-a": s } });
    expect(style({ background: "url(https://example.com/x.png)" })).toContain("use a hex colour");
    expect(style({ fontFamily: "x;}</style>" })).toContain("font");
    expect(errorsOf({ ...withHtml('<div data-part="tip"></div>'), styles: { tip: { width: 0, height: 0, borderLeftWidth: 20, borderBottomWidth: 20 } } })).toContain("draw a shape");
    expect(errorsOf(withHtml(`<div data-part="grid">${Array.from({ length: 61 }, (_, i) => `<div data-part="c${i}"></div>`).join("")}</div>`))).toContain("draw a picture");
    expect(errorsOf({ ...card(), slots: [{ ...card().slots[0], media: { root: "store", path: "a/logo.SVG" } }] })).toContain("SVG files are not allowed");
  });
  it("asks for a fit and a box on every text", () => {
    const { title: _t, ...fit } = card().fit;
    expect(errorsOf({ ...card(), fit })).toContain('title: it shows text, so it needs an entry in fit: {"mode":"shrink"}');
    expect(errorsOf({ ...card(), styles: { ...card().styles, title: { width: "100%", height: 20 } } })).toContain("title: fitted text needs its box");
    expect(errorsOf({ ...card(), fit: { ...card().fit, card: { mode: "wrap" } } })).toContain("card: it shows no text of its own");
    expect(errorsOf({ ...ad(), styles: { ...ad().styles, price: { ...ad().styles.price, rotate: 4 } } })).toContain("price: rotate does not apply to stretched text");
  });
  it("finds names that lead nowhere", () => {
    const s = card(), add = (k: Partial<MotionStudioTrack>) => errorsOf({ ...s, tracks: [...s.tracks, { ...s.tracks[0], id: "more", ...k }] });
    expect(add({ target: { part: "ghost" }, stagger: undefined })).toContain('ghost: there is no element with data-part="ghost"');
    expect(add({ target: { part: "title.2" }, stagger: undefined })).toContain('"title" is not split');
    expect(add({ target: { group: "ghosts" } })).toContain('moves group "ghosts", which does not exist');
    expect(errorsOf({ ...s, slots: [] })).toContain('photo: there is no slot "photo"; add an image slot');
    expect(errorsOf({ ...s, html: s.html.replace('data-part="count"', 'data-part="add"') })).toContain("used twice");
    expect(errorsOf({ ...s, html: `${s.html}loose` })).toContain('the text "loose" is in no part');
  });
  it("refuses two tracks on one property at once, and only warns when the stagger causes it", () => {
    const s = card(), again = (t: number) => ({ ...s, tracks: [...s.tracks, { id: "again", target: { part: "row-c" }, prop: "x", keys: [{ t, v: 0 }, { t: t + 200, v: 50 }], source: { status: "estimated" } }] });
    expect(errorsOf(again(300))).toContain('row-c: tracks "rows-x" and "again" both drive x at the same time');
    expect(validateMotionSpec(again(500))).toMatchObject({ ok: true, warnings: [{ part: "row-c" }] });
    expect(validateMotionSpec(again(600))).toMatchObject({ ok: true, warnings: [] });
  });
  it("warns once of a font that cannot travel with the piece, and says what is shown instead", () => {
    const told = (...stacks: string[]) => { const s = ad(); stacks.forEach((fontFamily, i) => { s.styles[["headline", "stage"][i]!] = { ...s.styles[["headline", "stage"][i]!], fontFamily }; }); const r = validateMotionSpec(s); return r.warnings.map((w) => w.message).filter((m) => m.includes("cannot travel")); };
    expect(told("'Futura Condensed', Inter, sans-serif", "Futura Condensed, Inter")).toEqual([expect.stringMatching(/^the font "Futura Condensed" cannot travel .* Inter is shown instead/)]);
    expect(told("Didot", "Arial, sans-serif")).toEqual([expect.stringMatching(/"Didot" .* Inter is shown instead/), expect.stringMatching(/"Arial" .* Inter is shown instead/)]);
    expect(told("Inter, Futura", "serif")).toEqual([]);
    expect(told("Futura, League Spartan, Inter", "'JetBrains Mono Variable'")).toEqual([expect.stringMatching(/^the font "Futura" cannot travel .* League Spartan is shown instead/)]);
  });
  it("asks for no family that the piece does not carry, and keeps the stack of the spec as it was written", () => {
    const s = ad(), file = [{ media: { root: "store" as const, path: "f.woff2" }, weight: 400, style: "normal" as const }];
    const asked = (fontFamily: MotionStudioStyle["fontFamily"], fonts: NonNullable<MotionStudioSpec["brand"]>["fonts"] = {}) => {
      const spec = { ...s, brand: { name: "Marl", colors: s.brand!.colors, fonts: { ...s.brand!.fonts, ...fonts } }, styles: { ...s.styles, headline: { ...s.styles.headline, fontFamily } } };
      return { css: /\[data-part="headline"\]\{[^}]*?font-family:([^;}]*)/.exec(motionCss(spec, readMotionMarkup(spec.html).markup, {}, ".x"))?.[1], needs: motionFonts(spec).map((f) => f.font.family) };
    };
    expect(asked("'Quill Grotesk', Arial, sans-serif")).toEqual({ css: '"x-font-inter",sans-serif', needs: ["Inter"] });
    expect(asked("Georgia, Inter Variable, serif").css).toBe('"x-font-inter",serif');
    expect(asked("'serif', -apple-system, system-ui").css).toBe('"x-font-inter",system-ui');
    expect(asked("Futura, League Spartan")).toEqual({ css: '"x-font-league-spartan","x-font-inter"', needs: ["League Spartan"] });
    expect(asked("League Spartan, Inter, sans-serif").css).toBe('"x-font-league-spartan","x-font-inter",sans-serif');
    expect(asked("ui-monospace, monospace").css).toBe("ui-monospace,monospace");
    expect(asked({ token: "own" }, { own: { stack: "Quill, Arial, serif", files: file } }).css).toBe('"x-own",serif');
    expect(asked("Quill, Futura", { own: { stack: "Quill, serif", files: file } }).css).toBe('"x-own"');
    s.styles.headline = { ...s.styles.headline, fontFamily: "Quill Grotesk, serif" }; const checked = validateMotionSpec(s);
    expect(checked.ok && checked.spec.styles.headline!.fontFamily).toBe("Quill Grotesk, serif");
  });
  it("warns when a stagger runs past its scene, and completes the reused list", () => {
    const s = ad(); s.slots[1] = { id: "headline", kind: "text", value: "A headline of forty letters for this scene" };
    const r = validateMotionSpec(s); expect(r.ok && r.warnings.map((w) => w.message).join()).toContain('headline: the last of its 35 members finishes at 2060 ms, after scene "Opening" ends at 2000 ms');
    const c = card(); c.slots[0] = { id: "photo", kind: "image", media: { root: "store", path: "a.png" }, alt: "", provenance: { from: "reference", frameMs: 40, region: { x: 0, y: 0, width: 0.5, height: 0.5 } } };
    expect(good(c).report.reused).toEqual([{ slot: "photo", what: "Photo, cut from the original video" }]);
  });
});

describe("validation, the harder cases", () => {
  it("says what to send instead, for the mistakes models make about the form", () => {
    const report = (reused: unknown) => errorsOf({ ...card(), report: { ...card().report, reused } });
    expect(report(["the photo"])).toContain('report.reused.0: each entry is {"slot":"its id","what":"what it shows"}');
    expect(report([{ slot: "photo" }])).toContain("report.reused.0.what: say in a few words what the slot shows");
    const part = Object.keys(card().styles)[0]!, styles = card().styles;
    expect(errorsOf({ ...card(), styles: { ...styles, [part]: { ...styles[part], lineHeight: 28 } } })).toContain("lineHeight is a multiple of the font size, such as 1.2, not pixels");
    expect(errorsOf({ ...card(), styles: { ...styles, [`"${part}"`]: {} } })).toContain("this name has quote marks or backslashes inside it; send the bare name, such as card-1.");
    expect(errorsOf({ ...card(), styles: { ...styles, "1st": {} } })).toMatch(/: a part is a data-part name, or name\.index/);
  });
  const estimated = { status: "estimated" } as const, warningsOf = (spec: unknown) => { const r = validateMotionSpec(spec); return r.warnings.map((w) => w.message).join("\n"); };
  const box = (style: object) => ({ ...withHtml('<div data-part="line"></div>'), styles: { line: style } });

  it("turns away a document that is too large before reading it", () => {
    // Only the check that runs first gives this message on its own. A clock here failed on a slow CI runner.
    const html = "<p>".repeat(4_000_000);
    expect(errorsOf({ ...card(), html })).toMatch(/^the spec is \d+ bytes and may be 524288;[^\n]*$/); expect(errorsOf({ ...card(), html: undefined, x: "a".repeat(600_000) }).split("\n")).toHaveLength(1);
    const loop: Record<string, unknown> = {}; loop.self = loop; expect(errorsOf(loop)).toContain("JSON");
  });
  it.each(["img", "video"])("refuses a text track on %s", (tag) => {
    const c = card(); c.tracks.push({ id: "words", target: { part: "photo" }, prop: "text", keys: [{ t: 0, v: "a" }], source: estimated });
    if (tag === "video") { c.html = c.html.replace("<img", "<video").replace('data-slot="photo">', 'data-slot="photo"></video>'); c.slots[0] = { ...c.slots[0], kind: "video" } as never; }
    expect(errorsOf(c)).toContain("photo: it shows a picture, so it cannot have a text track");
  });
  it("allows a line drawn by one border, not a shape drawn by several", () => {
    const line = { borderStyle: "solid", borderColor: "#cccccc" } as const;
    expect(errorsOf(box({ ...line, width: 200, height: 0, borderTopWidth: 1 }))).toBe(""); expect(errorsOf(box({ ...line, width: 0, height: 200, borderLeftWidth: 1 }))).toBe(""); expect(errorsOf(box({ ...line, width: 200, height: 0, borderWidth: 0, borderBottomWidth: 2 }))).toBe("");
    for (const edges of [{ borderWidth: 10 }, { borderTopWidth: 10, borderLeftWidth: 10 }, { borderWidth: 10, borderTopWidth: 0 }]) expect(errorsOf(box({ ...line, width: 0, height: 0, ...edges }))).toContain("several borders");
  });
  it("finds two tracks at once even when a third one sits between them", () => {
    const c = card(), y = (id: string, from: number, to: number): MotionStudioTrack => ({ id, target: { part: "count" }, prop: "y", keys: [{ t: from, v: 0 }, { t: to, v: 5 }], source: estimated }); c.tracks.push(y("long", 0, 1000), y("short", 100, 200), y("late", 500, 600));
    expect(errorsOf(c)).toContain('"long" and "short"'); expect(errorsOf(c)).toContain('"long" and "late"'); c.tracks.splice(-3, 3, y("a", 0, 100), y("b", 100, 200), y("c", 200, 300)); expect(errorsOf(c)).toBe("");
  });
  it("leaves members out of the checks of a track that leaves them out", () => {
    const c = card(), words: MotionStudioTrack = { id: "say", target: { group: "said", except: ["title"] }, prop: "text", keys: [{ t: 0, v: "a" }], source: estimated };
    c.html = c.html.replace('data-part="title"', 'data-part="title" data-group="said" data-slot="heading"').replace(">Today &amp; later<", "><").replace('<p data-part="count"', '<p data-part="count" data-group="said"'); c.slots.push({ id: "heading", kind: "text", value: "Today" }); c.tracks = [words];
    expect(errorsOf(c)).toBe("");
    const late = card(); late.tracks[0]!.stagger = { eachMs: 900 }; late.tracks[1]!.stagger = { eachMs: 0 }; expect(warningsOf(late)).toContain("finishes at 2200 ms"); late.tracks[0]!.target = { group: "rows", except: ["row-c"] }; expect(warningsOf(late)).toBe("");
  });
  it("refuses a slant that is too steep for its box", () => {
    const tall = (slant: number) => ({ ...withHtml('<p data-part="word">Tall</p>'), styles: { word: { width: 40, height: 200 } }, fit: { word: { mode: "stretch", slant } } });
    expect(errorsOf(tall(20))).toContain("word: a slant of 20 degrees moves the top of a 200 px tall box 73 px sideways, and the box is 40 px wide; use a smaller slant or a wider box"); expect(errorsOf(tall(-20))).toContain("a slant of -20 degrees"); expect(errorsOf(tall(10))).toBe("");
  });
  const row = (texts: string[], mode = "stretch", tags = { box: "", letter: "" }) => ({ ...withHtml(texts.map((x, i) => `<div data-part="box${i}"${tags.box}><p data-part="p${i}"${tags.letter}>${x}</p></div>`).join("")), styles: Object.fromEntries(texts.map((_, i) => [`p${i}`, { width: 40, height: 90 }])), fit: Object.fromEntries(texts.map((_, i) => [`p${i}`, { mode }])) });
  it("says so when a stretched word is cut into letters, as nobody can type another in its place", () => {
    expect(warningsOf(row(["O", "R", "LA"]))).toBe("p0: 3 stretched parts in a row hold one or two letters each (p0, p1, p2), so nobody can type another word here; make each word one part with one text slot");
    for (const fine of [row(["ORLA"]), row(["O", "R"]), row(["O", "R", "QUIST", "L", "A"]), row(["O", "R", "L"], "shrink"), row(["1", "2", "3"])]) expect(warningsOf(fine)).not.toContain("nobody can type");
    const moving = { ...row(["O", "R", "L"]), tracks: [{ id: "up", target: { part: "p1" }, prop: "y", keys: [{ t: 0, v: 9 }, { t: 300, v: 0 }], source: estimated }] }; expect(warningsOf(moving)).not.toContain("nobody can type");
  });
  it("leaves letters alone that move on their own, by a stagger or by the box around each", () => {
    const word = ["O", "R", "L", "A"], keys = [{ t: 0, v: 0 }, { t: 300, v: 1 }], group = ' data-group="letters"', target = { group: "letters" }, stagger = { eachMs: 40 };
    const letters = row(word, "stretch", { box: "", letter: group }), boxes = row(word, "stretch", { box: group, letter: "" });
    expect(warningsOf({ ...letters, tracks: [{ id: "in", target, prop: "opacity", keys, stagger, source: estimated }] })).toBe("");
    expect(warningsOf({ ...boxes, tracks: [{ id: "in", target, prop: "scale", keys, stagger, source: estimated }] })).toBe("");
    expect(warningsOf({ ...row(word), tracks: word.map((_, i) => ({ id: `in${i}`, target: { part: `box${i}` }, prop: "rotate", keys: keys.map((k) => ({ ...k, t: k.t + i * 50 })), source: estimated })) })).toBe("");
    // Moving all at once is the word moving, not its letters.
    expect(warningsOf({ ...letters, tracks: [{ id: "in", target, prop: "opacity", keys, source: estimated }] })).toContain("p0: 4 stretched parts");
    const whole = row(word); expect(warningsOf({ ...whole, html: `<div data-part="word">${whole.html}</div>`, tracks: [{ id: "in", target: { part: "word" }, prop: "scale", keys, source: estimated }] })).toContain("p0: 4 stretched parts");
    // Text split for an effect stays one part with one slot.
    const split = ad(); split.slots[1] = { id: "headline", kind: "text", value: "ORLA" }; expect(warningsOf(split)).toBe("");
  });
  it.each([
    ["a hyphen", ["C", "O", "-", "O", "P"]], ["a hyphen that does not break", ["T", "‑", "S", "H", "I", "R", "T"]], ["an apostrophe", ["D", "O", "N", "'", "T"]], ["a curly apostrophe", ["D", "O", "N", "’", "T"]],
    ["Greek", ["Ω", "Μ", "Ε", "Γ", "Α"]], ["Hebrew", ["ש", "ל", "ו", "ם"]], ["Chinese", ["東", "京", "都"]], ["accents of their own", ["V", "i", "e\u0323\u0302", "t"]], ["Thai", ["ที่", "นี่", "ดี"]], ["Hindi", ["क्ष", "मा", "क्\u200dष"]],
  ])("reads a cut word whole, with %s in it", (_name, texts) => { expect(warningsOf(row(texts))).toMatch(new RegExp(`^p0: ${texts.length} stretched parts in a row`)); });
  it("takes whole short words, and letters shown one after another, for what they are", () => {
    for (const fine of [["GO", "TO", "IT"], ["東京", "大阪", "京都"], ["I", "AM", "HE"], ["-", "-", "-"], ["1", "-", "2"]]) expect(warningsOf(row(fine))).toBe("");
    const scenes = (parts: string[][]) => parts.map((p, i) => ({ id: `s${i}`, name: `Scene ${i}`, startMs: i * 500, endMs: i * 500 + 500, parts: p }));
    expect(warningsOf({ ...row(["N", "O", "W"]), scenes: scenes([["box0"], ["box1"], ["box2"]]) })).toBe(""); expect(warningsOf({ ...row(["N", "O", "W"]), scenes: scenes([["box0", "box1", "box2"]]) })).toContain("p0: 3 stretched parts");
  });
  it("still accepts and edits a piece that was stored before cut words were remarked on", () => {
    const old = row(["O", "R", "L", "A"]), r = validateMotionSpec(old); expect(r.ok && JSON.stringify(r.spec)).toBe(JSON.stringify(old));
    const typed = apply(good(old), { op: "copy", target: { part: "p0" }, value: "E" }); expect(typed.spec.html).toBe(old.html.replace(">O<", ">E<")); expect(typed.warnings).toEqual([]);
  });
});

describe("edits", () => {
  const everything = (): [string, MotionStudioSpec, MotionStudioEdit][] => [
    ["retime", good(card()), { op: "retime", parts: ["card"], startMs: 200, durationMs: 800 }], ["retime one member", good(card()), { op: "retime", parts: ["row-b"], startMs: 500 }], ["ease", good(card()), { op: "ease", parts: ["add"], props: ["scale"], ease: [0.3, 0, 0, 1] }],
    ["stagger", good(card()), { op: "stagger", parts: ["card"], eachMs: 30, from: "last" }], ["distance", good(card()), { op: "distance", parts: ["row-a", "row-c"], factor: 0.5 }], ["colour", good(card()), { op: "color", parts: ["card"], prop: "color", value: "#ff00aa" }], ["animated colour", good(card()), { op: "color", parts: ["add"], prop: "background", value: "#00aa00" }],
    ["copy", good(card()), { op: "copy", target: { part: "title" }, value: "Now & <then>" }], ["animated copy", good(card()), { op: "copy", target: { part: "count" }, value: "9", atMs: 1200 }], ["slot copy", good(ad()), { op: "copy", target: { slot: "headline" }, value: "Hurry" }], ["letter colour", good(ad()), { op: "color", parts: ["headline.2"], prop: "color", value: { token: "accent" } }], ["letter timing", good(ad()), { op: "ease", parts: ["headline.1", "headline.2"], ease: "linear" }],
    ["media", good(card()), { op: "media", slot: "photo", swap: { media: { root: "store", path: "b.png" }, alt: "New", crop: { x: 0, y: 0, width: 0.5, height: 1 } } }], ["offset", good(card()), { op: "offset", parts: ["card", "title"], by: { x: 4, y: -3 } }],
    ["patch", good(card()), patched({ html: { "row-b": '<div data-part="row-b" data-group="rows"><span data-part="label-b">Call home</span><span data-part="tag">New</span></div>' }, styles: { tag: { width: 40, height: 20, fontSize: 12 } }, fit: { tag: { mode: "shrink" } } })],
    ["rebrand", good(ad()), { op: "rebrand", name: "Marl", colors: { accent: "#2a9d8f" }, fonts: { display: { stack: "Verdana, sans-serif" } }, text: { headline: "Take your time" } }],
  ];
  it.each(everything())("%s comes back to the same bytes, and forward again", (_name, spec, edit) => {
    const was = JSON.stringify(spec), r = apply(spec, edit); expect(JSON.stringify(spec)).toBe(was); expect(JSON.stringify(r.spec)).not.toBe(was);
    const back = applyMotionUndo(r.spec, r.undo); if (!back.ok) throw new Error(back.error); expect(JSON.stringify(back.spec)).toBe(was);
    const again = applyMotionUndo(back.spec, back.undo); expect(again.ok && JSON.stringify(again.spec)).toBe(JSON.stringify(r.spec));
  });
  it("splits a shared track for one member and leaves the others exactly where they were", () => {
    const spec = good(card()), r = apply(spec, { op: "retime", parts: ["row-b"], props: ["x"], durationMs: 200 }), times = Array.from({ length: 41 }, (_, i) => i * 25);
    expect(track(r.spec, "rows-x").target).toEqual({ group: "rows", except: ["row-b"] });
    expect(track(r.spec, "rows-x-row-b")).toMatchObject({ target: { part: "row-b" }, keys: [{ t: 100, v: -80 }, { t: 300, v: 0 }], source: { status: "measured", edited: true } });
    expect(JSON.stringify(track(r.spec, "rows-fade"))).toBe(JSON.stringify(track(spec, "rows-fade")));
    const a = states(spec, times), b = states(r.spec, times); a.forEach((s, i) => { for (const p of ["row-a", "row-c", "add"]) expect(b[i]![p]).toEqual(s[p]); });
  });
  it("retimes one move among several, and refuses to run into the next", () => {
    const spec = good(card()), r = apply(spec, { op: "retime", parts: ["add"], props: ["scale"], range: { fromMs: 1300, toMs: 1500 }, durationMs: 600 });
    expect(track(r.spec, "add-press").keys.map((k) => k.t)).toEqual([1000, 1150, 1300, 1900]);
    expect(refusal(spec, { op: "retime", parts: ["add"], props: ["scale"], range: { fromMs: 1000, toMs: 1150 }, durationMs: 400 })).toContain("a later move that starts at 1300 ms");
    expect(refusal(spec, { op: "retime", parts: ["add"], startMs: 1800 })).toContain("after the piece ends at 2000 ms");
  });
  it("scales distance around the resting place and keeps holds level", () => {
    const spec = good(card()), scale = (e: object) => track(apply(spec, { op: "distance", parts: ["add"], factor: 2, ...e } as MotionStudioEdit).spec, "add-press").keys.map((k) => k.v);
    expect(scale({})).toEqual([1, 0.8, 0.8, 1]); expect(scale({ range: { fromMs: 1000, toMs: 1150 } })).toEqual([1, 0.8, 0.8, 1]);
    expect(track(apply(spec, { op: "distance", parts: ["card"], factor: 0.5 }).spec, "rows-x").keys.map((k) => k.v)).toEqual([-40, 0]);
  });
  it("asks for the whole group before it changes a stagger", () => { expect(refusal(good(card()), { op: "stagger", parts: ["row-a"], eachMs: 10 })).toContain('stagger belongs to the whole of "rows"; select all 3'); });
  it("colours what is inside, and every key of an animated colour that looks the same", () => {
    const spec = good(card()), r = apply(spec, { op: "color", parts: ["row-b"], prop: "color", value: "#ff00aa" }).spec;
    expect([r.styles["row-b"]?.color, r.styles["label-b"]?.color, r.styles["row-a"]?.color]).toEqual(["#ff00aa", "#ff00aa", "#333333"]);
    expect(track(apply(spec, { op: "color", parts: ["add"], prop: "background", value: "#00aa00" }).spec, "add-colour").keys.map((k) => k.v)).toEqual(["#00aa00", "#1e40af", "#00aa00"]);
  });
  it("moves a selection once, however it was selected", () => { expect(apply(good(card()), { op: "offset", parts: ["title", "card"], by: { x: 5, y: 0 } }).spec.offsets).toEqual({ card: { x: 5, y: 0 } }); });
  it("drops the old crop, description and reused note with the old picture", () => {
    const c = card(); c.slots[0] = { id: "photo", kind: "image", media: { root: "store", path: "a.png" }, alt: "Old", provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } }, crop: { x: 0, y: 0, width: 0.5, height: 1 } };
    const r = apply(good(c), { op: "media", slot: "photo", swap: { media: { root: "store", path: "b.png" } } });
    expect(r.spec.slots[0]).toEqual({ id: "photo", kind: "image", media: { root: "store", path: "b.png" }, alt: "", provenance: { from: "user" } }); expect(r.spec.report.reused).toEqual([]); expect(r.warnings.map((w) => w.message).join()).toContain("has no alt text");
    // A description sent with it stays, and the same file keeps its own.
    const said = apply(good(c), { op: "media", slot: "photo", swap: { media: { root: "store", path: "b.png" }, alt: "New" } }), again = apply(good(c), { op: "media", slot: "photo", swap: { media: { root: "store", path: "a.png" } } });
    expect([said.spec.slots[0], again.spec.slots[0]]).toMatchObject([{ alt: "New" }, { alt: "Old" }]); expect([...said.warnings, ...again.warnings].filter((w) => w.message.includes("alt text"))).toEqual([]);
  });

  it("keeps where a picture came from when only its crop or description changes", () => {
    const c = card(), from = { from: "reference" as const, frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } };
    c.slots[0] = { id: "photo", kind: "image", media: { root: "store", path: "a.png" }, alt: "Old", provenance: from };
    const spec = good(c), r = apply(spec, { op: "media", slot: "photo", swap: { media: { root: "store", path: "a.png" }, alt: "New", crop: { x: 0, y: 0, width: 0.5, height: 1 } } });
    expect(r.spec.slots[0]).toMatchObject({ alt: "New", crop: { width: 0.5 }, provenance: from }); expect(spec.report.reused).toHaveLength(1); expect(r.spec.report.reused).toEqual(spec.report.reused);
  });
  it("keeps the crop and the in and out points of the same file until they are cleared by name", () => {
    const c = card(), clip = { root: "store" as const, path: "a.webm" }, crop = { x: 0, y: 0, width: 0.5, height: 1 };
    c.html = c.html.replace("<img", "<video").replace('data-slot="photo">', 'data-slot="photo"></video>');
    c.slots[0] = { id: "photo", kind: "video", media: clip, alt: "Old", provenance: { from: "user" }, crop, inMs: 200, outMs: 900 };
    const swapped = (swap: object) => apply(good(c), { op: "media", slot: "photo", swap: { media: clip, ...swap } }).spec.slots[0];
    expect(swapped({ alt: "New" })).toMatchObject({ alt: "New", crop, inMs: 200, outMs: 900 });
    const cleared = swapped({ crop: null, inMs: 0, outMs: null });
    expect(cleared).toMatchObject({ alt: "Old", inMs: 0 }); expect(cleared).not.toHaveProperty("crop"); expect(cleared).not.toHaveProperty("outMs");
    const other = swapped({ media: { root: "store", path: "b.webm" } });
    for (const key of ["crop", "inMs", "outMs"]) expect(other).not.toHaveProperty(key);
  });
  it("names each reused slot once, so that what it accepts can be read again", () => {
    const c = card(), from = { from: "reference" as const, frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } };
    c.slots = ["photo", "badge"].map((id) => ({ id, kind: "image", media: { root: "store", path: `${id}.png` }, alt: id, provenance: from }));
    c.report.reused = Array.from({ length: MOTION_STUDIO_LIMITS.maxSlots }, (_, i) => ({ slot: "photo", what: `Note ${i}` }));
    const spec = good(c); expect(spec.report.reused).toMatchObject([{ slot: "photo", what: "Note 0" }, { slot: "badge" }]); expect(MotionStudioSpecSchema.safeParse(spec).success).toBe(true);
  });

  it("patches the selection and leaves every other byte alone", () => {
    const spec = good(card()), r = apply(spec, patched({ styles: { "label-b": { width: 180, height: 24, fontSize: 14 } }, setTracks: [{ id: "b-in", target: { part: "row-b" }, prop: "x", keys: [{ t: 0, v: 50 }, { t: 200, v: 0 }], source: { status: "estimated" } }] }));
    const { styles, tracks, ...rest } = r.spec, { styles: s0, tracks: t0, ...rest0 } = spec; expect(JSON.stringify(rest)).toBe(JSON.stringify(rest0));
    for (const p of Object.keys(s0)) if (p !== "label-b") expect(JSON.stringify(styles[p])).toBe(JSON.stringify(s0[p]));
    expect(track(r.spec, "rows-x").target).toEqual({ group: "rows", except: ["row-b"] }); expect(JSON.stringify(tracks.slice(1, -1))).toBe(JSON.stringify(t0.slice(1)));
  });
  it.each([
    ["a style outside", patched({ styles: { "row-a": { height: 10 } } }), '"row-a" is outside the selection'], ["an offset outside", patched({ offsets: { add: { x: 1, y: 1 } } }), '"add" is outside'],
    ["a shared track", patched({ setTracks: [{ ...card().tracks[0]!, keys: [{ t: 0, v: 5 }] }] }), 'also moves "row-a"'], ["leaving the group, which would move the others up", patched({ html: { "row-b": '<div data-part="row-b"><span data-part="label-b">Call home</span></div>' } }), 'motion of "row-c"'],
    ["a name in use", patched({ html: { "row-b": '<div data-part="row-b" data-group="rows"><span data-part="add">x</span></div>' } }), 'already the name of a part outside'], ["another root", patched({ html: { "row-b": '<div data-part="other"></div>' } }), 'must be one element with data-part="row-b"'],
    ["a slot in use elsewhere", patched({ slots: [{ ...card().slots[0]!, alt: "x" } as never] }), 'also used by "photo"'], ["markup that is not allowed", patched({ html: { "row-b": '<div data-part="row-b"><svg></svg></div>' } }), "<svg> is not allowed"], ["a track of others", patched({ removeTracks: ["add-press"] }), "does not move the selection"],
  ])("refuses a patch that changes %s", (_name, edit, why) => { expect(refusal(good(card()), edit)).toContain(why); });
  it("removes a shared move for the selection only", () => { expect(track(apply(good(card()), patched({ removeTracks: ["rows-x"] })).spec, "rows-x").target).toEqual({ group: "rows", except: ["row-b"] }); });

  it("rebrands colours, fonts, copy and media in one step without touching the motion", () => {
    const spec = good(ad()), r = apply(spec, { op: "rebrand", name: "Marl & Sons", colors: { accent: "#2a9d8f", ink: "#000000" }, fonts: { display: { stack: "monospace" } }, text: { headline: "Take all the time you need", price: "Now 20% less" } });
    for (const key of ["tracks", "scenes", "markers", "interactions", "offsets", "styles", "fit", "splits", "html"] as const) expect(JSON.stringify(r.spec[key])).toBe(JSON.stringify(spec[key]));
    expect(r.spec.brand?.fonts.display).toEqual({ stack: "monospace", role: "headlines" });
    const out = renderMotion(r.spec, {}); expect(out.html).toContain("New from Marl &amp; Sons"); expect(out.css).toContain("#2a9d8f"); expect(out.css).not.toContain("#d1495b");
    expect(memberCounts(r.spec, readMotionMarkup(r.spec.html).markup).headline).toBe(21);
    expect(r.warnings.map((w) => w.message)).toEqual([expect.stringContaining("headline: y now finishes at 1500 ms instead of 900 ms, because the copy went from 6 pieces to 21 at the same stagger"), expect.stringContaining("headline: opacity now finishes at 1200 ms")]);
    expect(refusal(spec, { op: "rebrand", colors: { sky: "#fff" } })).toBe('there is no brand colour "sky"; this piece has ink, paper, accent');
  });
  it("rebrands a piece that names no brand by its own colours and fonts, and keeps nothing of the words it replaced", () => {
    const name = (id: string, left: number) => ({ [id]: { x: left, y: 0, width: 80, height: 40, fontFamily: "Inter, sans-serif", fontWeight: 900, color: "#FDF" } });
    const spec = good({
      version: 2, title: "Orla Quist spot", width: 200, height: 100, durationMs: 1000, background: "#000000", html: '<p data-part="orla" data-slot="orla-text"></p><p data-part="quist" data-slot="quistText"></p>',
      styles: { ...name("orla", 0), ...name("quist", 100) }, fit: { orla: { mode: "stretch" }, quist: { mode: "stretch" } }, offsets: { quist: { x: 2, y: 0 } },
      tracks: [{ id: "orla-x", target: { part: "orla" }, prop: "x", keys: [{ t: 0, v: 0 }, { t: 400, v: 30, ease: "ease-out" }], source: { status: "measured", method: "box of Orla", error: { value: 1, unit: "px" } } },
        { id: "quist-colour", target: { part: "quist" }, prop: "color", keys: [{ t: 0, v: "#ffddff" }, { t: 500, v: "#000000", ease: "hold" }], source: { status: "estimated" } }],
      slots: [{ id: "orla-text", kind: "text", value: "ORLA" }, { id: "quistText", kind: "text", value: "QUIST" }], markers: [{ id: "start", t: 0, label: "Orla Quist, pink" }, { id: "quist", t: 500, label: "Quist's turn" }, { id: "end", t: 1000, label: "End" }],
      interactions: [{ id: "play", trigger: "load", from: "start", to: "end" }], stillAt: "quist", report: { recreated: ["Every squeeze between Orla and Quist"], reused: [], notRecreated: [{ what: "Orla's letters", why: "Every one is drawn" }], confidence: "high" },
    });
    expect(brandOf(spec)).toMatchObject({ colors: { "color-1": { value: "#000000" }, "color-2": { value: "#FDF" } }, fonts: { "font-1": { stack: "Inter, sans-serif" } } }); expect(spec.brand).toBeUndefined();
    const r = apply(spec, { op: "rebrand", name: "Marl", colors: { "color-2": "#2a9d8f" }, text: { "orla-text": "EVERY", quistText: "LONG WEEK" } }), all = JSON.stringify(r.spec);
    expect(all).not.toMatch(/orla|quist|#fdf/i); expect(r.touched.sort()).toEqual(["word-1", "word-1-text", "word-2", "word-2Text"]);
    expect(r.spec.tracks.map((k) => [k.id, k.target])).toEqual([["word-1-x", { part: "word-1" }], ["word-2-colour", { part: "word-2" }]]);
    expect([r.spec.title, r.spec.markers.map((m) => m.label), r.spec.stillAt, r.spec.report.recreated, r.spec.report.notRecreated[0]]).toEqual(["Every Long Week spot", ["Every Long Week", "Long Week", "End"], "word-2", ["Before the rebrand: Every squeeze between word 1 and word 2"], { what: "Before the rebrand: word 1's letters", why: "Every one is drawn" }]);
    const plan = (s: MotionStudioSpec) => { const { tracks } = renderMotion(s, {}).doc; return JSON.stringify(tracks.map((k) => k.keys.map((key) => [key.t, key.ease, typeof key.v === "number" ? key.v : null]))); };
    expect(plan(r.spec)).toBe(plan(spec)); expect(renderMotion(r.spec, {}).css).toContain("#2a9d8f");
    const back = applyMotionUndo(r.spec, r.undo); expect(back.ok && JSON.stringify(back.spec)).toBe(JSON.stringify(spec));
    // The report is about the piece as it was: it says so once, stays within its limits, and a second rebrand does not touch it.
    const long = structuredClone(spec); long.report.recreated.push("The change from pink to black ".repeat(10));
    const once = apply(long, { op: "rebrand", colors: { "color-2": "#2a9d8f" } }), twice = apply(once.spec, { op: "rebrand", name: "Ferrow", text: { "orla-text": "FERROW" } });
    expect(once.spec.report.recreated.map((x) => [x.slice(0, 26), x.length <= 300])).toEqual([["Before the rebrand: Every ", true], ["Before the rebrand: The ch", true]]);
    expect(twice.spec.report.recreated[1]).toBe(once.spec.report.recreated[1]); expect(twice.spec.report.recreated[0]).toBe("Before the rebrand: Every squeeze between word 1 and Quist");
    // New words are not names of the old brand, and a word still shown is not taken out.
    expect(apply(spec, { op: "rebrand", text: { "orla-text": "QUIST ORLA" } }).spec.tracks.map((k) => k.id)).toEqual(["orla-x", "quist-colour"]);
  });
  it("remembers a rebrand, so pictures of the original are not taken for the new brand's", () => {
    const cut = { from: "reference" as const, frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } }, c = card(); c.slots[0] = { id: "photo", kind: "image", label: "Portrait", media: { root: "store", path: "a.png" }, alt: "Old", provenance: cut };
    c.html = c.html.replace('<h2 data-part="title">Today &amp; later</h2>', '<h2 data-part="title" data-slot="title"></h2>'); c.slots.push({ id: "title", kind: "text", value: "Today" });
    const spec = good(c), r = apply(spec, { op: "rebrand", text: { title: "Marl" } }); // A piece without brand tokens can be rebranded too.
    expect(originalsLeft(spec)).toEqual([]); expect(r.spec.rebranded).toBe(true); expect(originalsLeft(r.spec)).toEqual([{ slot: "photo", label: "Portrait" }]);
    expect(originalsLeft(apply(r.spec, { op: "media", slot: "photo", swap: { media: { root: "store", path: "b.png" }, alt: "New" } }).spec)).toEqual([]);
    const back = applyMotionUndo(r.spec, r.undo); expect(back.ok && JSON.stringify(back.spec)).toBe(JSON.stringify(spec));
  });
  it("says so when new copy no longer fits its scene", () => { expect(apply(good(ad()), { op: "rebrand", text: { headline: "A headline of forty letters for this scene" } }).warnings.map((w) => w.message).join()).toContain('after scene "Opening" ends at 2000 ms'); });
});

describe("limits", () => {
  it("allows only so many stretched texts, as each is measured by its pixels", () => {
    const many = (n: number) => { const ids = Array.from({ length: n }, (_, i) => `p${i}`); return { ...card(), html: Array.from({ length: Math.ceil(n / 50) }, (_, i) => `<div data-part="w${i}">${ids.slice(i * 50, i * 50 + 50).map((id) => `<p data-part="${id}">Hi</p>`).join("")}</div>`).join(""), styles: Object.fromEntries(ids.map((id) => [id, { width: 50, height: 20 }])), fit: Object.fromEntries(ids.map((id) => [id, { mode: "stretch" }])), tracks: [], interactions: [] }; };
    expect(errorsOf(many(200))).toBe(""); expect(errorsOf(many(201))).toBe("201 texts are stretched and 200 are allowed; use shrink for the ones that need not fill their box exactly");
  });
});

describe("edits stay inside what was asked for", () => {
  const estimated = { status: "estimated" } as const, words = (id: string, keys: [number, string][], target: MotionStudioTrack["target"] = { part: "count" }): MotionStudioTrack => ({ id, target, prop: "text", keys: keys.map(([t, v]) => ({ t, v })), source: estimated });
  const times = (spec: MotionStudioSpec, id: string) => track(spec, id).keys.map((k) => k.t), values = (spec: MotionStudioSpec, id: string) => track(spec, id).keys.map((k) => k.v);
  const without = (part: string, move = "rows-x") => { const c = card(); const k = track(c, move); k.target = { group: "rows", except: [part] }; return good(c); };

  it("keeps sound out of a scoped patch", () => {
    const sound = { id: "music", kind: "audio" as const, media: null, provenance: { from: "user" as const } };
    expect(refusal(good(card()), patched({ slots: [sound] }))).toContain('slot "music" is sound, which belongs to the whole piece');
    const c = card(); c.slots.push(sound); expect(refusal(good(c), patched({ slots: [{ ...sound, volume: 0.5 }] }))).toContain("belongs to the whole piece");
  });
  it("goes by who owns a group, not by who is in it now", () => {
    const a = ad(); a.slots[1] = { id: "headline", kind: "text", value: "" }; const spec = good(a);
    expect(refusal(spec, patched({ setTracks: [{ id: "letters-in", target: { part: "cta" }, prop: "y", keys: [{ t: 0, v: 5 }], source: estimated }] }, ["cta"]))).toContain('track "letters-in" is shared with "headline"');
    expect(refusal(spec, patched({ removeTracks: ["letters-in"] }, ["cta"]))).toContain("does not move the selection");
    expect(apply(spec, patched({ removeTracks: ["letters-in"] }, ["headline"])).spec.tracks.some((k) => k.id === "letters-in")).toBe(false);
  });
  it("wants the whole split text for a track on its group", () => {
    const spec = good(ad()), others = [1, 2, 3, 4, 5].map((i) => `headline.${i}`), mine = { id: "first-letter", target: { group: "headline", except: others }, prop: "scale" as const, keys: [{ t: 0, v: 1 }, { t: 100, v: 2 }], source: estimated };
    expect(refusal(spec, patched({ setTracks: [mine] }, ["headline.0"]))).toContain('track "first-letter" targets the group "headline", which also moves letters or words that later copy adds; select "headline"');
    expect(apply(spec, patched({ setTracks: [mine] }, ["headline"])).spec.tracks).toHaveLength(spec.tracks.length + 1);
    // Taking the last letter out of a shared track leaves the track for the copy to come.
    const lone = ad(); track(lone, "letters-in").target = { group: "headline", except: others };
    expect(track(apply(good(lone), patched({ removeTracks: ["letters-in"] }, ["headline.0"])).spec, "letters-in").target).toEqual({ group: "headline", except: [...others, "headline.0"] });
    expect(track(apply(good(lone), { op: "ease", parts: ["headline.0"], ease: "linear" }).spec, "letters-in").keys[1]!.ease).toEqual({ spring: { bounce: 0.2 } });
  });

  it("changes the words of the track that is playing", () => {
    const c = card(); c.tracks.push(words("count-2", [[1400, "2"], [1800, "3"]])); const r = apply(good(c), { op: "copy", target: { part: "count" }, value: "9", atMs: 1900 });
    expect([values(r.spec, "count-text"), values(r.spec, "count-2")]).toEqual([["0", "1"], ["2", "9"]]); expect([track(r.spec, "count-2").source.edited, track(r.spec, "count-text").source.edited]).toEqual([true, undefined]);
  });
  it("changes the words of the part itself, never of one inside it", () => {
    const c = card(); c.tracks.push(words("label", [[0, "One"], [500, "Two"]], { part: "label-a" })); expect(refusal(good(c), { op: "copy", target: { part: "card" }, value: "9" })).toContain('"card" shows no text of its own');
  });
  it("asks before changing words that several parts share", () => {
    const a = ad(); a.html = a.html.replace('data-slot="kicker"', 'data-slot="headline"'); const spec = good(a);
    expect(refusal(spec, { op: "copy", target: { part: "kicker" }, value: "New" })).toBe('"kicker" and "headline" show the same slot "headline"; to change them all, change the slot "headline", or give "kicker" its own slot first');
    expect(apply(spec, { op: "copy", target: { slot: "headline" }, value: "New" }).touched).toEqual(["headline", "kicker"]);
  });
  it("colours the track that plays at the time, and the nearer key of a change", () => {
    const c = card(); c.tracks.push({ id: "bg2", target: { part: "add" }, prop: "background", keys: [{ t: 1700, v: "#2563eb" }, { t: 1900, v: "#111111", ease: "linear" }], source: estimated });
    const spec = good(c), paint = (atMs?: number) => { const r = apply(spec, { op: "color", parts: ["add"], prop: "background", value: "#00aa00", ...(atMs === undefined ? {} : { atMs }) }).spec; return [values(r, "add-colour"), values(r, "bg2")]; };
    const first = ["#2563eb", "#1e40af", "#2563eb"], second = ["#2563eb", "#111111"], green = "#00aa00";
    expect(paint()).toEqual([[green, "#1e40af", green], second]); expect(paint(1140)).toEqual([["#2563eb", green, "#2563eb"], second]); expect(paint(1010)).toEqual([[green, "#1e40af", green], second]);
    expect(paint(1720)).toEqual([first, [green, "#111111"]]); expect(paint(1890)).toEqual([first, ["#2563eb", green]]);
    track(c, "bg2").keys[1]!.ease = "hold"; expect(values(apply(good(c), { op: "color", parts: ["add"], prop: "background", value: green, atMs: 1890 }).spec, "bg2")).toEqual([green, "#111111"]);
  });
  it("will not change a stagger outside the range", () => {
    const c = card(); track(c, "rows-x").keys.push({ t: 800, v: 0 }, { t: 1200, v: 40 }); const spec = good(c), edit = (range?: { fromMs: number; toMs: number }, props?: ["x"]): MotionStudioEdit => ({ op: "stagger", parts: ["card"], eachMs: 20, ...(range ? { range } : {}), ...(props ? { props } : {}) });
    expect(refusal(spec, edit({ fromMs: 0, toMs: 400 }, ["x"]))).toBe('the x move of "rows" also has keys outside 0 to 400 ms, and one stagger holds for the whole track; leave out the range to change all of it, or give this move its own track first');
    expect(track(apply(spec, edit({ fromMs: 0, toMs: 1200 }, ["x"])).spec, "rows-x").stagger).toEqual({ eachMs: 20 });
    expect(refusal(spec, { op: "retime", parts: ["card"], props: ["x"], range: { fromMs: 0, toMs: 400 }, durationMs: 300 })).toContain("one stagger holds for the whole track");
    expect(times(apply(spec, { op: "retime", parts: ["card"], props: ["x"], range: { fromMs: 0, toMs: 400 }, startMs: 50 }).spec, "rows-x")).toEqual([50, 450, 800, 1200]);
  });
  it("starts the first selected member at startMs and lands the last one after durationMs", () => {
    const seen = (spec: MotionStudioSpec, parts: string[], prop: string) => { const { doc } = renderMotion(spec, {}), plan = planMotion(doc, memberCounts(spec, readMotionMarkup(spec.html).markup)), all = parts.flatMap((p) => plan[p]![prop]!); return [Math.min(...all.map((k) => k.start)), Math.max(...all.map((k) => k.delay + k.keys[k.keys.length - 1]!.t))]; };
    const move = (spec: MotionStudioSpec, parts: string[], over: object) => apply(spec, { op: "retime", parts, props: ["x"], ...over } as MotionStudioEdit).spec, rest = without("row-a"), all = ["row-a", "row-b", "row-c"];
    expect(seen(move(rest, ["row-b", "row-c"], { startMs: 500 }), ["row-b", "row-c"], "x")).toEqual([500, 1000]);
    expect(seen(move(rest, ["row-b", "row-c"], { startMs: 500, durationMs: 250 }), ["row-b", "row-c"], "x")).toEqual([500, 750]);
    expect(refusal(rest, { op: "retime", parts: ["row-b", "row-c"], props: ["x"], startMs: 50 })).toContain("cannot start before 100 ms");
    const whole = move(good(card()), ["card"], { startMs: 200, durationMs: 1200 }); expect(seen(whole, all, "x")).toEqual([200, 1400]); expect(track(whole, "rows-x")).toMatchObject({ keys: [{ t: 200 }, { t: 1000 }], stagger: { eachMs: 200 } });
    // Members split off by the edit end up with the same timing as the group would.
    expect(seen(move(good(card()), ["row-b", "row-c"], { startMs: 300, durationMs: 1000 }), ["row-b", "row-c"], "x")).toEqual([300, 1300]);
    expect(refusal(good(card()), { op: "retime", parts: ["card"], props: ["x"], startMs: 1500 })).toContain("finish at 2100 ms");
  });

  it("refuses an undo that would lose a later edit", () => {
    const one = apply(good(card()), { op: "copy", target: { part: "count" }, value: "7" }), two = apply(one.spec, { op: "copy", target: { part: "count" }, value: "8" });
    const stale = applyMotionUndo(two.spec, one.undo); expect(stale).toEqual({ ok: false, error: "this undo no longer fits: the document has changed since that edit; undo the later edits first" });
    const back = applyMotionUndo(two.spec, two.undo); expect(back.ok && applyMotionUndo(back.spec, one.undo).ok).toBe(true);
    // A later edit that splits a track moves the ones after it along; the undo must not land on another track.
    const c = card(); c.tracks.unshift({ ...c.tracks[2]!, id: "twin", target: { part: "count" } }); c.tracks.push({ ...c.tracks[3]!, id: "last-twin", target: { part: "photo" } });
    const press = apply(good(c), { op: "retime", parts: ["add"], props: ["scale"], startMs: 1100 }), split = apply(press.spec, { op: "ease", parts: ["row-b"], props: ["x"], ease: "linear" });
    expect(applyMotionUndo(split.spec, press.undo).ok).toBe(false);
  });
  it("lists the parts that use what a rebrand changes", () => {
    const spec = good(ad()), touched = (e: object) => apply(spec, { op: "rebrand", ...e } as MotionStudioEdit).touched.sort();
    expect(touched({ colors: { accent: "#2a9d8f" } })).toEqual(["cta", "kicker", "offer"]); expect(touched({ fonts: { display: { stack: "serif" } } })).toEqual(["headline", "price"]); expect(touched({ name: "Marl" })).toEqual(["kicker", "logo"]);
    expect(touched({ colors: { accent: "#d1495b" }, name: "Pebble" })).toEqual([]);
    const c = card(); c.brand = { name: "Pebble", colors: {}, fonts: {} }; c.html = c.html.replace("Read", "{brand.name}"); c.tracks.push(words("said", [[0, "Hi"], [90, "{brand.name}"]], { part: "title" })); expect(apply(good(c), { op: "rebrand", name: "Marl" }).touched.sort()).toEqual(["label-c", "title"]);
  });
  it("rebrands media with the words and colours, and takes all of it back", () => {
    const a = ad(); a.html = a.html.replace('<p data-part="logo" data-slot="logo"></p>', '<img data-part="logo" data-slot="logo">'); delete a.fit.logo; a.styles.logo = { width: 100, height: 50 };
    a.slots = [...a.slots.filter((s) => s.id !== "logo"), { id: "logo", kind: "image", media: { root: "store", path: "old.png" }, alt: "Pebble", provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } }, crop: { x: 0, y: 0, width: 0.5, height: 1 } }];
    const spec = good(a), r = apply(spec, { op: "rebrand", name: "Marl", colors: { ink: "#000000" }, text: { cta: "Buy" }, media: { logo: { media: { root: "store", path: "new.png" }, alt: "Marl" } } });
    expect(r.spec.slots.find((s) => s.id === "logo")).toEqual({ id: "logo", kind: "image", media: { root: "store", path: "new.png" }, alt: "Marl", provenance: { from: "user" } }); expect(r.spec.report.reused).toEqual([]); expect(r.touched).toEqual(expect.arrayContaining(["logo", "cta", "headline", "kicker"]));
    for (const key of ["tracks", "markers", "styles", "html"] as const) expect(JSON.stringify(r.spec[key])).toBe(JSON.stringify(spec[key]));
    const back = applyMotionUndo(r.spec, r.undo); expect(back.ok && JSON.stringify(back.spec)).toBe(JSON.stringify(spec));
  });
  it("names a picture without a description by its id, in words", () => {
    const names = (id: string, alt = "") => { const c = card(), old = c.slots[0]!.id; c.html = c.html.replace(`data-slot="${old}"`, `data-slot="${id}"`); c.slots[0] = { id, kind: "image", media: { root: "store", path: "a.png" }, alt, provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } } } as never; return good(c).report.reused.find((r) => r.slot === id)?.what; };
    expect([names("rec-dot-img"), names("recDot"), names("img"), names("rec-dot-img", "red dot")]).toEqual(["Rec dot", "Rec Dot", "Img", "Red dot"].map((n) => `${n}, cut from the original video`));
  });
  it("renews the reused note when a patch puts other media in", () => {
    const c = card(), slot = { id: "photo", kind: "image" as const, media: { root: "store" as const, path: "a.png" }, alt: "Old", provenance: { from: "reference" as const, frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } } }; c.slots[0] = slot; c.report.reused = [{ slot: "photo", what: "the old photo" }];
    const put = (over: object) => apply(good(c), patched({ slots: [{ ...slot, ...over } as never] }, ["photo"])).spec.report.reused;
    expect(put({ media: { root: "store", path: "b.png" }, provenance: { from: "user" } })).toEqual([]); expect(put({ media: { root: "store", path: "b.png" } })).toEqual([{ slot: "photo", what: "Old, cut from the original video" }]); expect(put({ alt: "New" })).toEqual([{ slot: "photo", what: "the old photo" }]);
  });
});

describe("pages and exports", () => {
  const files = { "slot:photo": { bytes: HALVES, mime: "image/gif" } }, spec = (): MotionStudioSpec => { const c = card(); c.slots[0] = { ...c.slots[0], media: { root: "store", path: "a.gif" } } as never; return good(c); };
  it("lists the files a piece needs", () => {
    const s = spec(); s.brand = { name: "X", colors: {}, fonts: { body: { stack: "serif", files: [{ media: { root: "store", path: "f.woff2" }, weight: [100, 900], style: "normal" }] } } };
    expect(motionAssets(s).map((a) => [a.key, a.kind])).toEqual([["slot:photo", "image"], ["font:body:0", "font"]]);
  });
  it("puts media beside the file above the limit", () => {
    expect(exportMotionHtml(spec(), files)).toMatchObject({ layout: "file", files: [{ path: "index.html" }] }); expect(exportMotionHtml(spec(), files, { inlineBytes: 10 })).toMatchObject({ layout: "folder", files: [{ path: "index.html" }, { path: "media/slot-photo.gif", content: HALVES }] });
    const react = exportMotionReact(spec(), files, { inlineBytes: 10 }); expect(react.files.map((f) => f.path)).toEqual(["ListCard.tsx", "public/motion/list-card/slot-photo.gif"]); expect(react.files[0]!.content).toContain('"/motion/list-card/slot-photo.gif"');
  });
  it("refuses SVG by its type, and says which slots are empty", () => {
    expect(() => exportMotionHtml(spec(), { "slot:photo": { bytes: HALVES, mime: "image/svg+xml" } })).toThrow("image files can be png, jpg, webp, avif, gif"); expect(exportMotionHtml(spec()).notes).toEqual(['Slot "photo" is empty, because its file was not supplied.']);
  });
  it("writes a component that uses nothing but React", () => {
    const code = String(exportMotionReact(good(ad())).files[0]!.content); expect(code.match(/^import .*$/gm)).toEqual(['import { useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";']); expect(code).toContain("export function AutumnAd(props: AutumnAdProps)"); expect(code).toContain("headline?: string;"); expect(code.toLowerCase()).not.toContain("stash");
  });
  it("cannot be broken out of by copy", () => {
    const s = apply(good(ad()), { op: "copy", target: { slot: "kicker" }, value: "</script><script>alert(1)</script>" }).spec, page = motionPage(s, {}); expect(page.match(/<script/g)).toHaveLength(1); expect(page).toContain("&lt;/script&gt;");
    expect(() => motionPage(s, {}, { mediaOrigins: ["https://a.com; script-src *"] })).toThrow("is not an origin");
  });
});

describe("exports, the harder cases", () => {
  const user = { from: "user" } as const, code = (spec: MotionStudioSpec, files = {}, options = {}) => String(exportMotionReact(spec, files, options).files[0]!.content), mini = (body: string, over: object = {}) => good({ ...withHtml(`<p data-part="line"${body}</p>`), title: "Mini", styles: { line: { width: 200, height: 40 } }, fit: { line: { mode: "shrink" } }, ...over });
  const music = { id: "music", kind: "audio" as const, media: null, provenance: user }, picture = (id: string) => ({ id, kind: "image" as const, media: { root: "store" as const, path: `${id}.gif` }, alt: id, provenance: user });

  it("never names a prop after something every object has", () => {
    for (const [id, key] of [["ValueOf", "valueOf2"], ["has-own-property", "hasOwnProperty2"], ["Class_Name", "className2"]] as const) { const text = code(mini(` data-slot="${id}">`, { slots: [{ id, kind: "text", value: "Hi" }] })); expect(text).toContain(`${key}: props.${key} ?? "Hi"`); expect(text).toContain(`  ${key}?: string;`); }
  });
  it("gives a declared sound its element and rule even while it is empty", () => {
    const c = card(); c.slots.push({ ...music, startMs: 500, volume: 0.5 }); const text = code(good(c)), page = String(exportMotionHtml(good(c)).files[0]!.content);
    expect(text).toContain("musicSrc?: string;"); expect(text).toContain('{content.musicSrc ? <audio data-media="music" src={content.musicSrc} preload="auto" /> : null}'); expect(text).toContain('"audio":{"startMs":500,"inMs":0,"volume":0.5}'); expect(text).toContain("muted?: boolean;"); expect(page).not.toContain("<audio"); expect(page).not.toContain("Turn sound on");
  });
  it("names media files that differ without their case", () => {
    const c = card(); c.html = c.html.replace("</h2>", '</h2><img data-part="second" data-slot="Photo">'); c.styles.second = { width: 10, height: 10 }; c.slots = [picture("photo"), picture("Photo")];
    const gif = { bytes: HALVES, mime: "image/gif" }, out = exportMotionHtml(good(c), { "slot:photo": gif, "slot:Photo": gif }, { inlineBytes: 0 }), names = out.files.map((f) => f.path.toLowerCase()); expect(names).toHaveLength(3); expect(new Set(names).size).toBe(3); for (const f of out.files.slice(1)) expect(String(out.files[0]!.content)).toContain(`src="${f.path}"`);
  });
  it("counts a picture once for every place it is written to", () => {
    const c = card(); c.html = c.html.replace("</h2>", '</h2><img data-part="second" data-slot="photo">'); c.styles.second = { width: 10, height: 10 }; c.slots = [picture("photo")];
    const files = { "slot:photo": { bytes: HALVES, mime: "image/gif" } }, size = HALVES.length; expect(exportMotionHtml(good(c), files, { inlineBytes: size * 2 }).layout).toBe("file"); expect(exportMotionHtml(good(c), files, { inlineBytes: size * 2 - 1 }).layout).toBe("folder"); expect(exportMotionReact(good(c), files, { inlineBytes: size }).layout).toBe("file");
  });
  it("prints a brand name as it is written", () => {
    for (const name of ["A$&B", "$$", "$`x", "$1"]) expect(renderMotion(apply(good(ad()), { op: "rebrand", name }).spec, {}).html).toContain(`New from ${name.replaceAll("&", "&amp;")}<`);
  });
  it("starts with the words of the first frame", () => {
    const c = card(); track(c, "count-text").keys[0]!.v = "Ready"; const spec = good(c);
    expect(renderMotion(spec, {}).html).toContain('<span class="sm-fit sm-shrink">Ready</span>'); expect(code(spec)).toContain('{"Ready"}');
  });
  it("says what split text needs", () => { const note = expect.stringContaining("Intl.Segmenter"); expect(exportMotionReact(good(ad())).notes).toContainEqual(note); expect(exportMotionReact(good(card())).notes).not.toContainEqual(note); });

  it("refuses pictures that move on their own clock", () => {
    const text = (s: string) => [...s].map((c) => c.charCodeAt(0)), be = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255], le = (n: number) => be(n).reverse(), chunk = (type: string, body: number[]) => [...be(body.length), ...text(type), ...body, 0, 0, 0, 0];
    const image = [...HALVES.slice(19, -1)], gif = (n: number) => [...HALVES.slice(0, 19), ...[0x21, 0xfe, 3, 0x2c, 0x2c, 0x2c, 0], ...Array.from({ length: n }, () => image).flat(), 0x3b];
    const png = (...chunks: number[][]) => [137, 80, 78, 71, 13, 10, 26, 10, ...chunk("IHDR", Array(13).fill(0)), ...chunks.flat(), ...chunk("IDAT", text("acTL")), ...chunk("IEND", [])];
    const part = (type: string, body: number[]) => [...text(type), ...le(body.length), ...body, ...(body.length % 2 ? [0] : [])], webp = (...chunks: number[][]) => { const body = chunks.flat(); return [...text("RIFF"), ...le(body.length + 4), ...text("WEBP"), ...body]; };
    const avif = (brand: string) => [...be(20), ...text("ftyp"), ...text(brand), 0, 0, 0, 0, ...text("mif1")];
    const put = (bytes: number[], mime: string) => { const c = card(); c.slots = [picture("photo")]; return () => exportMotionHtml(good(c), { "slot:photo": { bytes: Uint8Array.from(bytes), mime } }); };
    for (const [bytes, mime] of [[gif(2), "image/gif"], [png(chunk("acTL", [...be(3), ...be(0)])), "image/png"], [webp(part("VP8X", Array(10).fill(0)), part("ANMF", [1, 2, 3]), part("ANMF", [1])), "image/webp"], [avif("avis"), "image/avif"], [gif(2), "image/png"]] as const) expect(put([...bytes], mime), mime).toThrow('"photo" is an animated picture, which runs on its own clock and would not follow the piece; save it as MP4 or WebM and use a video slot');
    for (const [bytes, mime] of [[gif(1), "image/gif"], [png(), "image/png"], [png(chunk("acTL", [...be(1), ...be(0)])), "image/png"], [webp(part("VP8 ", text("ANMFANMF"))), "image/webp"], [avif("avif"), "image/avif"], [[], "image/gif"], [gif(2).slice(0, 25), "image/gif"], [[...webp().slice(0, 12), ...text("ANMF"), 255, 255, 255, 255], "image/webp"]] as const) expect(put([...bytes], mime), mime).not.toThrow();
  });

  it("checks, warns and renames where a picture already shows a part", () => {
    const cut = { ...picture("photo"), provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } } } as const, over = (slot: object) => good({ ...ad(), background: "#ffffff", html: `<div data-part="shot"><img data-part="photo" data-slot="photo"><p data-part="paris-title" data-slot="paris-text"></p><b data-part="line"></b></div>`, styles: { photo: { width: 90, height: 90 }, "paris-title": { width: 90, height: 20 } }, fit: { "paris-title": { mode: "shrink" } }, splits: {}, tracks: [], scenes: [], interactions: [], stillAt: undefined, brand: undefined, slots: [slot, { id: "paris-text", kind: "text", value: "Paris" }] });
    expect(() => over({ ...cut, alreadyShows: ["nobody"] })).toThrow('names "nobody", which is no part of the markup'); expect(() => over({ ...cut, alreadyShows: ["shot"] })).toThrow('would hide the image itself, which is inside "shot"');
    const idle = validateMotionSpec(over({ ...cut, alreadyShows: ["line"] })); expect(idle.warnings.map((w) => w.message).filter((m) => m.includes("alreadyShows"))).toEqual([]);
    const spec = over({ ...cut, alreadyShows: ["paris-title"] }), notYet = 'the new words of "paris-title" do not show yet: the picture in "photo" is cut from the original and has the old words in it. They show once that picture is replaced', said = (r: ReturnType<typeof apply>) => r.warnings.map((w) => w.message);
    expect(said(apply(spec, { op: "copy", target: { slot: "paris-text" }, value: "Rome" }))).toEqual([notYet]); expect(said(apply(spec, { op: "copy", target: { part: "paris-title" }, value: "Rome" }))).toEqual([notYet]); expect(said(apply(spec, { op: "offset", parts: ["paris-title"], by: { x: 1, y: 0 } }))).toEqual([]);
    const swap = { media: { root: "store", path: "mine.png" }, alt: "Mine" } as const, own = apply(spec, { op: "media", slot: "photo", swap }); expect(said(apply(own.spec, { op: "copy", target: { slot: "paris-text" }, value: "Rome" }))).toEqual([]); expect(renderMotion(own.spec, {}).doc.covered).toBeUndefined(); expect(said(apply(spec, { op: "rebrand", text: { "paris-text": "Rome" }, media: { photo: swap } }))).toEqual([]);
    // A rebrand takes the old word out of the ids, here too, and an undo brings all of it back.
    const words = apply(spec, { op: "rebrand", text: { "paris-text": "Rome" } }), names = words.spec.slots.flatMap((s) => ("alreadyShows" in s ? s.alreadyShows : [])); expect(names).toEqual(["word-1-title"]); expect(renderMotion(words.spec, {}).doc.covered).toEqual({ photo: names }); expect(said(words)).toEqual([notYet.replace("paris-title", "word-1-title")]);
    const back = applyMotionUndo(words.spec, words.undo); expect(back.ok && JSON.stringify(back.spec)).toBe(JSON.stringify(spec));
    // Taking the part out takes its name out of a slot that is not selected, and nothing else may change there.
    const gone = apply(over({ ...cut, alreadyShows: ["line", "paris-title"] }), patched({ html: { shot: '<div data-part="shot"><img data-part="photo" data-slot="photo"><b data-part="line"></b></div>' } }, ["shot"])); expect(gone.spec.slots[0]).toMatchObject({ alreadyShows: ["line"] });
    const react = code(spec); expect(react).toContain('Shows once the media of "photo" is replaced'); expect(code(own.spec)).not.toContain("DOC.covered");
  });

  it("follows a part that is itself a cut: a logo over footage, with a line in the logo", () => {
    const from = { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } } as const, box = { width: 90, height: 90 }, mine = (path: string) => ({ media: { root: "store", path }, alt: "Mine" }) as const, said = (r: ReturnType<typeof apply>) => r.warnings.map((w) => w.message);
    const over = (film: string[], logo: string[]) => good({ ...ad(), background: "#ffffff", html: '<video data-part="film" data-slot="film"></video><div data-part="badge"><img data-part="logo" data-slot="logo"></div><p data-part="line" data-slot="line-text"></p>', styles: { film: box, logo: box, line: { width: 90, height: 20 } }, fit: { line: { mode: "shrink" } }, splits: {}, tracks: [], scenes: [], interactions: [], stillAt: undefined, brand: undefined,
      slots: [{ ...picture("film"), kind: "video", provenance: from, ...(film.length ? { alreadyShows: film } : {}) }, { ...picture("logo"), provenance: from, ...(logo.length ? { alreadyShows: logo } : {}) }, { id: "line-text", kind: "text", value: "Sale" }] });
    const spec = over(["badge"], ["line"]), covered = (s: MotionStudioSpec) => renderMotion(s, {}).doc.covered; expect(covered(spec)).toEqual({ film: ["badge", "line"], logo: ["line"] });
    // With a new logo the footage still shows the old one and its line, so neither may show.
    const logo = apply(spec, { op: "media", slot: "logo", swap: mine("logo.png") }); expect(covered(logo.spec)).toEqual({ film: ["badge", "line"] }); expect(said(logo)).toContain('the new media of "badge" does not show yet: the footage in "film" is cut from the original and has the old one in it. It shows once that footage is replaced');
    const film = apply(spec, { op: "media", slot: "film", swap: mine("film.mp4") }); expect(covered(film.spec)).toEqual({ logo: ["line"] }); expect(said(film)).toContain('"logo" now shows, and is still cut from the original, with the old background around it. Replace it too');
    expect(said(apply(logo.spec, { op: "media", slot: "film", swap: mine("film.mp4") })).filter((m) => m.includes("still cut"))).toEqual([]);
    const props = code(spec); expect(props).toContain('logo: address of an image file. Shows once the media of "film" is replaced'); expect(props).toContain('Shows once the media of "film" and "logo" is replaced');
    // Two slots may not hide each other, however long the way round is.
    expect(() => over(["logo"], ["film"])).toThrow('would hide the video itself, which is inside "film", a part named by a slot it names');
  });

  it("writes components that pass a strict type check", () => {
    const need = createRequire(fileURLToPath(new URL("../../../apps/web/package.json", import.meta.url))), dir = mkdtempSync(join(tmpdir(), "stash-motion-types-")), types = dirname(need.resolve("@types/react/package.json"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const video = { ...card(), html: '<video data-part="clip" data-slot="clip"></video>', styles: { clip: { width: 100, height: 100 } }, fit: {}, tracks: [], interactions: [], slots: [{ ...picture("clip"), kind: "video", crop: { x: 0, y: 0, width: 0.5, height: 1 } }, { ...music, media: { root: "store", path: "t.wav" } }] };
    const pieces: Record<string, MotionStudioSpec> = {
      Ad: good(ad()), Card: good(card()), Footage: good(video), Literal: mini(">Hello"), Tagged: mini(">&lt;Split screen&gt;"), Slotted: mini(' data-slot="line">', { slots: [{ id: "line", kind: "text", value: "Hi" }] }), Letters: mini(">Hello", { splits: { line: { by: "characters" } } }),
      Shapes: good({ ...withHtml('<div data-part="box"></div>'), styles: { box: { width: 10, height: 10 } } }), Silent: mini(">Hello", { slots: [music] }), Odd: mini(' data-slot="ValueOf">', { slots: [{ id: "ValueOf", kind: "text", value: "Hi" }] }), Covered: good({ ...withHtml('<img data-part="photo" data-slot="photo"><p data-part="line">One</p>'), styles: { photo: { width: 90, height: 90 }, line: { width: 200, height: 40 } }, fit: { line: { mode: "wrap" } }, slots: [{ ...picture("photo"), provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } }, alreadyShows: ["line"] }] }), Lines: good({ ...withHtml('<p data-part="line">One</p>'), styles: { line: { width: 200, height: 40 } }, fit: { line: { mode: "wrap" } } }),
    };
    const names = Object.entries(pieces).map(([name, spec]) => { const file = join(dir, `${name}.tsx`); writeFileSync(file, code(spec, { "slot:clip": { bytes: new Uint8Array(4), mime: "video/webm" }, "slot:music": { bytes: new Uint8Array(4), mime: "audio/wav" } }, { name })); return file; });
    const program = ts.createProgram(names, { strict: true, noUncheckedIndexedAccess: true, noUnusedLocals: true, noUnusedParameters: true, noImplicitReturns: true, noEmit: true, skipLibCheck: true, isolatedModules: true, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"], types: [], paths: { react: [join(types, "index.d.ts")], "react/*": [join(types, "*")] } });
    expect(ts.getPreEmitDiagnostics(program).map((d) => `${d.file?.fileName.slice(dir.length)} ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`)).toEqual([]);
  }, 60_000);
});

describe("clipInset and 2.5D perspective warnings", () => {
  it("validates numeric clip inset bounds and refuses arbitrary clipPath", () => {
    const base = card();
    expect(validateMotionSpec({ ...base, styles: { ...base.styles, card: { ...base.styles.card, clipTop: 0, clipRight: 25, clipBottom: 50, clipLeft: 100 } } }).ok).toBe(true);
    expect(errorsOf({ ...base, styles: { ...base.styles, card: { ...base.styles.card, clipTop: -1 } } })).toContain("clipTop");
    expect(errorsOf({ ...base, styles: { ...base.styles, card: { ...base.styles.card, clipRight: 101 } } })).toContain("clipRight");
    expect(errorsOf({ ...base, styles: { ...base.styles, card: { ...base.styles.card, clipPath: "polygon(0 0, 100% 0, 100% 100%)" } } })).toContain('"clipPath" is not a field here');
  });

  it("compiles rest clip insets only when non-zero and formats animated clip-path", () => {
    const c = card();
    const zero = renderMotion(good({ ...c, styles: { ...c.styles, card: { ...c.styles.card, clipTop: 0, clipRight: 0, clipBottom: 0, clipLeft: 0 } } }), {});
    expect(zero.css).not.toContain("clip-path:");
    const clipped = good({ ...c, styles: { ...c.styles, card: { ...c.styles.card, clipTop: 10, clipRight: 20, clipBottom: 30, clipLeft: 40 } } });
    expect(renderMotion(clipped, {}).css).toContain("clip-path:inset(10% 20% 30% 40%)");
    expect(motionStyle({ clipTop: 25, clipLeft: 10 })).toEqual({ "clip-path": "inset(25% 0% 0% 10%)" });
    expect(motionStyle({ clipTop: 0, clipRight: 0, clipBottom: 0, clipLeft: 0 })).toEqual({ "clip-path": "none" });
    expect(motionStyle({ opacity: 0.5 })).toEqual({ opacity: "0.5" });
  });

  it("warns when 2.5D rotation or z is used without perspective, and clears with self or ancestor perspective", () => {
    const base = card();
    const { perspective: _p, ...cardNoPersp } = base.styles.card!;
    const make = (styles: Record<string, MotionStudioStyle>, tracks: MotionStudioTrack[] = []) => {
      const r = validateMotionSpec({ ...base, styles: { ...base.styles, card: cardNoPersp, ...styles }, tracks: [...base.tracks, ...tracks] });
      expect(r.ok).toBe(true);
      return r.warnings.map((w) => w.message).join("\n");
    };
    expect(make({ card: { ...cardNoPersp, rotateX: 20 } })).toContain("transformPerspective");
    expect(make({ title: { ...base.styles.title, z: 40 } })).toContain("perspective");
    expect(make({ title: { ...base.styles.title } }, [{ id: "ry", target: { part: "title" }, prop: "rotateY", keys: [{ t: 0, v: 0 }, { t: 400, v: 30 }], source: { status: "estimated" } }])).toContain("rotateY");
    expect(make({ card: { ...cardNoPersp, rotateX: 20, transformPerspective: 800 } })).not.toContain("card:");
    expect(make({ card: { ...cardNoPersp, perspective: 900 }, title: { ...base.styles.title, rotateY: 15, z: 30 } })).not.toContain("perspective");
    // perspective on the element itself does not provide perspective to itself
    expect(make({ card: { ...cardNoPersp, rotateX: 20, perspective: 900 } })).toContain("transformPerspective");
    // transformPerspective on a split parent does not apply to child members, and non-preserve3d middle flattens grandparent perspective
    const nested: MotionStudioSpec = {
      ...base,
      html: '<div data-part="outer"><div data-part="mid"><div data-part="leaf"></div></div><p data-part="word">Hi</p></div>',
      styles: { outer: { perspective: 900 }, mid: {}, leaf: { rotateX: 20 }, word: { width: 80, height: 30, transformPerspective: 800 } },
      fit: { word: { mode: "shrink" } }, splits: { word: { by: "characters" } }, slots: [], tracks: [{ id: "w-ry", target: { group: "word" }, prop: "rotateY", keys: [{ t: 0, v: 0 }, { t: 400, v: 30 }], source: { status: "estimated" } }], interactions: [],
    };
    const r = validateMotionSpec(nested);
    expect(r.ok).toBe(true);
    const w = r.warnings.map((x) => x.message).join("\n");
    expect(w).toContain("leaf");
    expect(w).toContain("word.0");
    const preserved = validateMotionSpec({ ...nested, styles: { ...nested.styles, mid: { preserve3d: true } } });
    expect(preserved.ok).toBe(true);
    expect(preserved.warnings.map((x) => x.message).join("\n")).not.toContain("leaf");
  });
});
