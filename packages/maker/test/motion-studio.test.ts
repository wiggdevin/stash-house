import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MotionStudioEditSchema, cubicBezier, type MotionStudioEdit, type MotionStudioSpec, type MotionStudioTrack } from "@stash/schema";
import { applyMotionEdit, applyMotionUndo, exportMotionHtml, exportMotionReact, memberCounts, motionAssets, motionPage, readMotionMarkup, renderMotion, validateMotionSpec } from "../src/motion-studio";
import { easeAt, mixColor, motionAt, motionStyle, planMotion, splitText, springAt, staggerDelay, stretchMatrix, valueAt } from "../src/motion-studio/runtime";
import * as embedded from "../src/motion-studio/runtime.generated";
import { EMBED_FILE, buildEmbed } from "../scripts/embed-motion-runtime";
import { HALVES, ad, card } from "./fixtures/motion-studio";

const good = (spec: unknown): MotionStudioSpec => { const r = validateMotionSpec(spec); if (!r.ok) throw new Error(r.errors.map((e) => e.message).join("\n")); return r.spec; };
const errorsOf = (spec: unknown): string => { const r = validateMotionSpec(spec); return r.ok ? "" : r.errors.map((e) => e.message).join("\n"); };
const withHtml = (html: string) => ({ ...card(), html, styles: {}, fit: {}, tracks: [], slots: [], interactions: [] });
const apply = (spec: MotionStudioSpec, edit: MotionStudioEdit) => { const r = applyMotionEdit(spec, MotionStudioEditSchema.parse(edit)); if (!r.ok) throw new Error(r.error); return r; };
const refusal = (spec: MotionStudioSpec, edit: MotionStudioEdit): string => { const r = applyMotionEdit(spec, edit); return r.ok ? "" : r.error; };
const states = (spec: MotionStudioSpec, times: number[]) => { const { doc } = renderMotion(spec, {}), plan = planMotion(doc, memberCounts(spec, readMotionMarkup(spec.html).markup)); return times.map((t) => motionAt(doc, plan, t)); };
const track = (spec: MotionStudioSpec, id: string): MotionStudioTrack => spec.tracks.find((k) => k.id === id)!;
const patched = (patch: Extract<MotionStudioEdit, { op: "patch" }>["patch"], parts = ["row-b"]): MotionStudioEdit => ({ op: "patch", parts, patch });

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
    expect(errorsOf({ ...withHtml('<div data-part="tip"></div>'), styles: { tip: { width: 0, height: 0, borderLeftWidth: 20 } } })).toContain("draw a shape");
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
  it("warns when a stagger runs past its scene, and completes the reused list", () => {
    const s = ad(); s.slots[1] = { id: "headline", kind: "text", value: "A headline of forty letters for this scene" };
    const r = validateMotionSpec(s); expect(r.ok && r.warnings.map((w) => w.message).join()).toContain('headline: the last of its 35 members finishes at 2060 ms, after scene "Opening" ends at 2000 ms');
    const c = card(); c.slots[0] = { id: "photo", kind: "image", media: { root: "store", path: "a.png" }, alt: "", provenance: { from: "reference", frameMs: 40, region: { x: 0, y: 0, width: 0.5, height: 0.5 } } };
    expect(good(c).report.reused).toEqual([{ slot: "photo", what: "photo, cut from the reference" }]);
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
  it("drops the old crop and the reused note with the old picture", () => {
    const c = card(); c.slots[0] = { id: "photo", kind: "image", media: { root: "store", path: "a.png" }, alt: "Old", provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } }, crop: { x: 0, y: 0, width: 0.5, height: 1 } };
    const r = apply(good(c), { op: "media", slot: "photo", swap: { media: { root: "store", path: "b.png" } } });
    expect(r.spec.slots[0]).toEqual({ id: "photo", kind: "image", media: { root: "store", path: "b.png" }, alt: "Old", provenance: { from: "user" } }); expect(r.spec.report.reused).toEqual([]); expect(r.warnings.map((w) => w.message).join()).toContain("alt text of the old image");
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
    const spec = good(ad()), r = apply(spec, { op: "rebrand", name: "Marl & Sons", colors: { accent: "#2a9d8f", ink: "#000000" }, fonts: { display: { stack: "Verdana, sans-serif" } }, text: { headline: "Take all the time you need", price: "Now 20% less" } });
    for (const key of ["tracks", "scenes", "markers", "interactions", "offsets", "styles", "fit", "splits", "html"] as const) expect(JSON.stringify(r.spec[key])).toBe(JSON.stringify(spec[key]));
    expect(r.spec.brand?.fonts.display).toEqual({ stack: "Verdana, sans-serif", role: "headlines" });
    const out = renderMotion(r.spec, {}); expect(out.html).toContain("New from Marl &amp; Sons"); expect(out.css).toContain("#2a9d8f"); expect(out.css).not.toContain("#d1495b");
    expect(memberCounts(r.spec, readMotionMarkup(r.spec.html).markup).headline).toBe(21);
    expect(r.warnings.map((w) => w.message)).toEqual([expect.stringContaining("headline: y now finishes at 1500 ms instead of 900 ms, because the copy went from 6 pieces to 21 at the same stagger"), expect.stringContaining("headline: opacity now finishes at 1200 ms")]);
    expect(refusal(spec, { op: "rebrand", colors: { sky: "#fff" } })).toBe('there is no brand colour "sky"; this piece has ink, paper, accent');
  });
  it("says so when new copy no longer fits its scene", () => { expect(apply(good(ad()), { op: "rebrand", text: { headline: "A headline of forty letters for this scene" } }).warnings.map((w) => w.message).join()).toContain('after scene "Opening" ends at 2000 ms'); });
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
