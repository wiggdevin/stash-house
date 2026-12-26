import type { MotionStudioSpec } from "@stash/schema";

const system = "sans-serif", estimated = { status: "estimated" } as const;

/** A 32 x 32 clip of three plain colours, half a second each: red, green, blue. */
export const COLOUR_CLIP = Uint8Array.from(Buffer.from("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", "base64"));
/** Two plain colours side by side: the left half red, the right half blue (a 2 x 1 GIF). */
export const HALVES = Uint8Array.from([71, 73, 70, 56, 57, 97, 2, 0, 1, 0, 128, 0, 0, 255, 0, 0, 0, 0, 255, 44, 0, 0, 0, 0, 2, 0, 1, 0, 0, 2, 2, 68, 10, 0, 59]);
/** One second of a quiet tone. */
export function tone(): Uint8Array {
  const rate = 8000, out = new Uint8Array(44 + rate), view = new DataView(out.buffer), text = (at: number, s: string) => out.set(Array.from(s, (c) => c.charCodeAt(0)), at);
  text(0, "RIFF"); view.setUint32(4, 36 + rate, true); text(8, "WAVEfmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true); text(36, "data"); view.setUint32(40, rate, true);
  for (let i = 0; i < rate; i++) out[44 + i] = 128 + Math.round(8 * Math.sin(i / 3));
  return out;
}

/** A three-scene ad for a made-up brand. The scenes meet in a hard cut at 2000 ms and an overlap from 3800 to 4200 ms. */
export const ad = (): MotionStudioSpec => ({
  version: 2, title: "Autumn ad", width: 640, height: 360, durationMs: 6000, background: { token: "paper" },
  html: '<div data-part="open"><p data-part="kicker" data-slot="kicker"></p><h1 data-part="headline" data-slot="headline"></h1></div>'
    + '<div data-part="offer"><p data-part="price" data-slot="price"></p><p data-part="terms" data-slot="terms"></p></div>'
    + '<div data-part="close"><p data-part="logo" data-slot="logo"></p><button data-part="cta" data-slot="cta"></button></div>',
  styles: {
    open: { position: "absolute", left: 0, top: 0, width: 640, height: 360 }, offer: { position: "absolute", left: 0, top: 0, width: 640, height: 360, background: { token: "accent" } }, close: { position: "absolute", left: 0, top: 0, width: 640, height: 360 },
    kicker: { position: "absolute", left: 40, top: 40, width: 300, height: 30, fontSize: 20, color: { token: "accent" } },
    headline: { position: "absolute", left: 40, top: 100, width: 560, height: 160, fontFamily: { token: "display" }, fontSize: 72, fontWeight: 700, color: { token: "ink" }, textAlign: "center" },
    price: { x: 60, y: 60, width: 520, height: 120, fontFamily: { token: "display" }, fontSize: 80, color: { token: "paper" } }, terms: { position: "absolute", left: 60, top: 220, width: 520, height: 80, fontSize: 24, lineHeight: 1.3, color: { token: "paper" } },
    logo: { position: "absolute", left: 120, top: 110, width: 400, height: 60, fontSize: 48, fontWeight: 700, textAlign: "center", color: { token: "ink" } }, cta: { position: "absolute", left: 220, top: 220, width: 200, height: 48, fontSize: 20, textAlign: "center", color: { token: "paper" }, background: { token: "accent" }, radius: 24, padding: 8 },
  },
  fit: { kicker: { mode: "shrink" }, headline: { mode: "shrink" }, price: { mode: "stretch", slant: 8 }, terms: { mode: "wrap" }, logo: { mode: "shrink" }, cta: { mode: "shrink" } },
  splits: { headline: { by: "characters" }, terms: { by: "words" } },
  tracks: [
    { id: "letters-in", target: { group: "headline" }, prop: "y", keys: [{ t: 200, v: 60 }, { t: 700, v: 0, ease: { spring: { bounce: 0.2 } } }], stagger: { eachMs: 40 }, source: estimated },
    { id: "letters-fade", target: { group: "headline" }, prop: "opacity", keys: [{ t: 200, v: 0 }, { t: 400, v: 1, ease: "linear" }], stagger: { eachMs: 40 }, source: estimated },
    { id: "price-in", target: { part: "price" }, prop: "width", keys: [{ t: 2000, v: 40 }, { t: 2600, v: 520, ease: [0.2, 0.8, 0.2, 1] }], source: { status: "fitted", method: "box tracking", error: { value: 0.6, unit: "px" } } },
    { id: "terms-in", target: { group: "terms" }, prop: "opacity", keys: [{ t: 2600, v: 0 }, { t: 2900, v: 1, ease: "ease-out" }], stagger: { eachMs: 60, from: "center" }, source: estimated },
    { id: "close-in", target: { part: "close" }, prop: "x", keys: [{ t: 3800, v: 640 }, { t: 4200, v: 0, ease: "ease-in-out" }], source: estimated },
    { id: "cta-colour", target: { part: "cta" }, prop: "background", keys: [{ t: 4400, v: { token: "ink" } }, { t: 4800, v: { token: "accent" }, ease: "linear" }], source: estimated },
  ],
  offsets: {},
  scenes: [{ id: "opening", name: "Opening", startMs: 0, endMs: 2000, parts: ["open"] }, { id: "offering", name: "Offer", startMs: 2000, endMs: 4200, parts: ["offer"] }, { id: "closing", name: "Close", startMs: 3800, endMs: 6000, parts: ["close"] }],
  brand: { name: "Pebble", colors: { ink: { value: "#14213d", role: "text" }, paper: { value: "#ffffff" }, accent: { value: "#d1495b", role: "accent" } }, fonts: { display: { stack: "ui-serif, serif", role: "headlines" } }, logo: "logo" },
  slots: [
    { id: "kicker", kind: "text", value: "New from {brand.name}" }, { id: "headline", kind: "text", value: "Go slow" }, { id: "price", kind: "text", value: "Half price" },
    { id: "terms", kind: "text", value: "All week in every shop" }, { id: "logo", kind: "text", value: "{brand.name}" }, { id: "cta", kind: "text", value: "Shop now" },
  ],
  markers: [{ id: "start", t: 0, label: "Start" }, { id: "end", t: 6000, label: "End" }], interactions: [], stillAt: "end",
  report: { recreated: ["The headline"], reused: [], notRecreated: [], confidence: "medium" },
});

/** A list card: a stagger group, a card inside a card, media, 3D and interactions. */
export const card = (): MotionStudioSpec => ({
  version: 2, title: "List card", width: 400, height: 300, durationMs: 2000, background: "#f4f4f5",
  html: '<div data-part="card" role="group" aria-label="Tasks"><h2 data-part="title">Today &amp; later</h2><div data-part="row-a" data-group="rows"><span data-part="label-a">Water plants</span></div><div data-part="row-b" data-group="rows"><span data-part="label-b">Call home</span></div><div data-part="row-c" data-group="rows"><span data-part="label-c">Read</span></div><img data-part="photo" data-slot="photo"></div><button data-part="add">Add</button><p data-part="count">0</p>',
  styles: {
    card: { position: "absolute", left: 20, top: 20, width: 360, height: 210, padding: 16, background: "#ffffff", radius: 12, display: "flex", flexDirection: "column", gap: 8, shadows: [{ x: 0, y: 2, blur: 8, color: "rgba(0,0,0,0.1)" }], fontFamily: system, perspective: 800 },
    title: { width: 200, height: 28, fontSize: 20, fontWeight: 700, color: "#111111" },
    "row-a": { height: 32, width: 220, color: "#333333" }, "row-b": { height: 32, width: 220 }, "row-c": { height: 32, width: 220, rotateY: 10 },
    "label-a": { width: 200, height: 24, fontSize: 16 }, "label-b": { width: 200, height: 24, fontSize: 16, color: "#444444" }, "label-c": { width: 200, height: 24, fontSize: 16 },
    photo: { position: "absolute", left: 260, top: 60, width: 80, height: 80, radius: 8 },
    add: { position: "absolute", left: 20, top: 245, width: 90, height: 36, fontSize: 16, textAlign: "center", color: "#ffffff", background: "#2563eb", radius: 18 }, count: { position: "absolute", left: 130, top: 245, width: 60, height: 36, fontSize: 20 },
  },
  fit: { title: { mode: "shrink" }, "label-a": { mode: "shrink" }, "label-b": { mode: "shrink" }, "label-c": { mode: "shrink" }, add: { mode: "shrink" }, count: { mode: "shrink" } },
  tracks: [
    { id: "rows-x", target: { group: "rows" }, prop: "x", keys: [{ t: 0, v: -80 }, { t: 400, v: 0, ease: "ease-out" }], stagger: { eachMs: 100 }, source: { status: "measured", method: "edge fit", error: { value: 0.4, unit: "px" } } },
    { id: "rows-fade", target: { group: "rows" }, prop: "opacity", keys: [{ t: 0, v: 0 }, { t: 300, v: 1, ease: "linear" }], stagger: { eachMs: 100 }, source: estimated },
    { id: "add-press", target: { part: "add" }, prop: "scale", keys: [{ t: 1000, v: 1 }, { t: 1150, v: 0.9, ease: "ease-out" }, { t: 1300, v: 0.9 }, { t: 1500, v: 1, ease: { spring: { bounce: 0.5 } } }], source: estimated },
    { id: "add-colour", target: { part: "add" }, prop: "background", keys: [{ t: 1000, v: "#2563eb" }, { t: 1150, v: "#1e40af", ease: "linear" }, { t: 1500, v: "#2563eb", ease: "linear" }], source: estimated },
    { id: "count-text", target: { part: "count" }, prop: "text", keys: [{ t: 0, v: "0" }, { t: 1150, v: "1" }], source: estimated },
    { id: "photo-order", target: { part: "photo" }, prop: "order", keys: [{ t: 0, v: 1 }, { t: 1000, v: 3 }], source: estimated },
  ],
  offsets: {}, slots: [{ id: "photo", kind: "image", media: null, alt: "Two plain colours", provenance: { from: "user" } }],
  markers: [{ id: "start", t: 0, label: "Start" }, { id: "ready", t: 1000, label: "Ready" }, { id: "pressed", t: 1150, label: "Pressed" }], interactions: [{ id: "enter", trigger: "load", from: "start", to: "ready" }, { id: "press", trigger: "press", part: "add", from: "ready", to: "pressed" }],
  report: { recreated: ["The card"], reused: [], notRecreated: [], confidence: "high" },
});

/** Controls with states of their own: two toggles, and a button with a hover and a press that share one. The panel fades in on load. */
export const toggles = (): MotionStudioSpec => {
  const button = (top: number) => ({ position: "absolute" as const, left: 10, top, width: 40, height: 30, background: "#2563eb" });
  const slide = (part: string, from: number) => ({ id: `${part}-on`, target: { part }, prop: "x" as const, keys: [{ t: from, v: 0 }, { t: from + 600, v: 100, ease: "linear" as const }], source: estimated });
  return {
    version: 2, title: "Toggles", width: 300, height: 200, durationMs: 3000, background: "#ffffff",
    html: '<div data-part="panel"><button data-part="one" aria-label="One"></button><button data-part="two" aria-label="Two"></button><button data-part="three" aria-label="Three"></button></div>',
    styles: { panel: { position: "absolute", left: 0, top: 0, width: 300, height: 200 }, one: button(10), two: button(60), three: button(110) }, fit: {},
    tracks: [
      { id: "panel-in", target: { part: "panel" }, prop: "opacity", keys: [{ t: 0, v: 0 }, { t: 400, v: 1, ease: "linear" }], source: estimated },
      slide("one", 500), slide("two", 1100),
      { id: "three-states", target: { part: "three" }, prop: "x", keys: [{ t: 1700, v: 0 }, { t: 1900, v: 10, ease: "linear" }, { t: 2000, v: 0, ease: "hold" }, { t: 2100, v: 4, ease: "linear" }], source: estimated },
    ],
    offsets: {}, slots: [],
    markers: [["start", 0], ["ready", 400], ["a", 500], ["b", 1100], ["c", 1700], ["d", 1900], ["e", 2000], ["f", 2100]].map(([id, t]) => ({ id: id as string, t: t as number, label: id as string })),
    interactions: [
      { id: "enter", trigger: "load", from: "start", to: "ready" },
      { id: "one-toggle", trigger: "click", part: "one", from: "a", to: "b", owns: ["one"] },
      { id: "two-toggle", trigger: "click", part: "two", from: "b", to: "c", owns: ["two"] },
      { id: "three-hover", trigger: "hover", part: "three", from: "c", to: "d", owns: ["three"] },
      { id: "three-press", trigger: "press", part: "three", from: "e", to: "f", owns: ["three"] },
    ],
    stillAt: "ready", report: { recreated: ["The toggles"], reused: [], notRecreated: [], confidence: "high" },
  };
};
